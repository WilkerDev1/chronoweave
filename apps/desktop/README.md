# ChronoWeave desktop and Android host (Tauri 2)

`apps/desktop/src-tauri` is the native shell around the web client (`apps/web`). It builds for Linux first (deb and AppImage), and the same crate builds the Android app.

- **Offline-first.** Every feature runs against a local SQLite database through `tracker-storage`, the persistence layer the server uses. You never need a network connection.
- **Background delta sync.** When you sign in to a `tracker-server`, the app syncs over `POST /api/v1/sync/push` and `POST /api/v1/sync/pull`. Each round is triggered by a timer, by a local change, by a server push over SSE, or from the tray.
- **Desktop integration (Linux).** The app has a system tray, native notifications, single-instance focus, and a `--background` start for the systemd user unit.
- **Android.** The Wear OS bridge (`apps/android-wear-bridge`) is exposed as Tauri commands.

```
apps/desktop/
├── android-bridge/WearBridgePlugin.kt   Kotlin Tauri plugin (copied into gen/android, see "Android")
└── src-tauri/
    ├── Cargo.toml        package + bin "chronoweave-desktop", member of the root workspace
    ├── tauri.conf.json   productName ChronoWeave, identifier dev.chronoweave.tracker
    ├── capabilities/     window permissions (core, notification, shell:allow-open)
    ├── icons/            copied from packaging/assets/icons
    ├── src/
    │   ├── lib.rs           app wiring, window, tray-on-close, event bridge
    │   ├── commands.rs      IPC commands (mirror of the REST API)
    │   ├── local_engine.rs  local DB, device identity, backups, CSV
    │   ├── sync_worker.rs   push/pull rounds, SSE listener, token refresh, sync.json
    │   ├── tray.rs          tray menu (desktop only)
    │   ├── notify.rs        long-timer reminders, conflict notifications
    │   ├── mobile.rs        Wear OS bridge commands (Android; unsupported_on_desktop elsewhere)
    │   └── secure_fs.rs     atomic 0600 files, 0700 dirs
    └── tests/http_sync.rs   end-to-end against a real tracker-server over HTTP
```

> **Workspace note.** `src-tauri/Cargo.toml` has its own empty `[workspace]` table and its own `Cargo.lock`. That lets it build independently while the root workspace is under review. It points at `../../../crates/tracker-core` and `../../../crates/tracker-storage` by path. When you add `apps/desktop/src-tauri` to the root `members`, delete that table and `src-tauri/Cargo.lock`. Then the root `--frozen` builds in `packaging/arch/PKGBUILD` cover it, and the binary lands in the root `target/` where the packaging scripts look for it.

## Linux: build and run

Requirements:

| Distribution | Packages |
|---|---|
| Arch | `webkit2gtk-4.1 gtk3 libayatana-appindicator librsvg` |
| Debian/Ubuntu | `libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev` |

On either distribution, install the Tauri CLI with `cargo install tauri-cli --version '^2' --locked`.

Common commands:

```sh
cd apps/desktop
cargo tauri dev                              # runs `npm --prefix ../web run dev` and loads http://127.0.0.1:5173
cargo tauri build --bundles deb,appimage     # runs `npm --prefix ../web run build` and embeds ../../web/dist
cargo test --manifest-path src-tauri/Cargo.toml
```

Plain `cargo check` and `cargo test` load `devUrl` and don't need the web build. Release builds (the `custom-protocol` feature, which `cargo tauri build` enables) embed `apps/web/dist` at compile time and fail if it's missing. In that case, run `npm --prefix apps/web run build` first.

### CLI and autostart

```
chronoweave-desktop [--background]
```

`--background` starts with no window, only the tray, so timers, reminders and sync keep running. `packaging/debian/chronoweave-desktop.service` uses it:

```sh
systemctl --user enable --now chronoweave-desktop.service
```

Launching ChronoWeave again focuses the running instance (D-Bus name `dev.chronoweave.tracker.SingleInstance`). A second `--background` launch is a no-op. Closing the window hides it to the tray. Use **Salir** in the tray to quit. If no tray is available (no appindicator), closing the window quits the app.

### Tray

| Entry | Action |
|---|---|
| *status line* | "2 en marcha · 1 en pausa". The tooltip and indicator label show the running count. |
| Abrir ChronoWeave | Shows and focuses the window. |
| Pausar todos | Pauses every running timer locally. The change then syncs. |
| Sincronizar ahora | Runs a sync round. The label shows the sync state. |
| Salir | Quits the app. |

### Notifications

- **Long timer.** Fires when a running timer exceeds `settings.long_timer_hours` (0 disables it). The check runs every minute, once per timer.
- **Sync conflict.** Fires when a local edit lost to a newer version from another device.

## Data on disk

The data lives at `~/.local/share/dev.chronoweave.tracker/` on Linux and in the app files dir on Android. The directory is mode 0700.

| File | Contents |
|---|---|
| `local.db` (+ `-wal`, `-shm`), 0600 | SQLite database (WAL) with the full domain and a local `sync_log`. |
| `device.json`, 0600 | Id of the single on-device account. It never leaves the device: the server re-owns pushed entities. |
| `sync.json`, 0600 | `server_url`, `access_token`, `refresh_token`, `last_seq`, `client_id`, the server user id, and the sync bookkeeping. |
| `backups/`, 0700 | `chronoweave-backup-*.json`: full JSON backups with attachments. One is made automatically every 24 h, and the newest 14 are kept. |

## Sync

1. **Push.** Local `sync_log` records after `book.local_seq` are compacted to the latest state of each entity and pushed with `base_revision` set to the last server revision seen.
   - Change ids are UUIDv5 of device, local account and local seq, so a retried push is idempotent.
2. **Pull.** Changes after `last_seq` that came from other clients are applied locally through the store's own sync engine, under the reserved client id `chronoweave-remote`. They are never pushed back.
   - Conflicts resolve last-writer-wins on `updated_at`, the same rule the server uses.
3. **First link of a fresh device.** If nothing was edited locally yet, the device adopts the server's catalog and settings. This avoids duplicating the starter quick activities. A device with local history pushes everything, and nothing is lost.

Rounds run:
- every `interval_secs` (60 s by default; failures back off from 15 s up to 5 min),
- 1.5 s after a local mutation,
- when `GET /api/v1/events` (SSE) reports a change from another client,
- on demand.

A 401 refreshes the access token once, serialized so the rotating refresh token is never presented twice. If that fails, the state goes to `offline` with `error_code: "unauthorized"`.

To connect to the home server on `pve01`:

```js
await invoke("sync_login", { server_url: "http://10.0.0.88:4311", email, password })
```

### Events

| Event | Payload |
|---|---|
| `chronoweave://sync-state` | `{ state: "synced"\|"syncing"\|"offline"\|"conflict", configured, server_url, account_email, client_id, last_seq, last_synced_at, last_error, error_code, pending_changes, interval_secs, last_round }` |
| `chronoweave://data-changed` | `{ entity_types: ["time_entry", …], source: "local"\|"sync" }`. Debounced to 200 ms. Refetch the affected views. |

## IPC commands

All commands use snake_case argument names, matching the REST JSON. Errors reject with `{ code, message, field?, current? }`. The codes are `not_found`, `conflict` (with `current`), `validation`, `invalid_state`, `offline`, `unauthorized`, `sync_not_configured`, and `unsupported_on_desktop`.

| Area | Commands |
|---|---|
| App | `app_info`, `show_main_window` |
| Catalog | `get_catalog`; `list_/create_/update_/delete_` + `client(s)`, `project(s)`, `task(s)`, `tag(s)`, `quick_activit(y/ies)`; `get_project`. Update commands take `{ id, patch }`; create commands take `{ input }`. |
| Timers | `list_timers`, `timer_counts`, `start_timer { req? }`, `pause_timer`/`resume_timer`/`stop_timer { id, at? }`, `pause_all_timers`, `stop_all_timers` |
| Entries | `list_entries { query? }`, `get_entry`, `create_entry { input }`, `update_entry { id, patch }`, `delete_entry`, `restore_entry`, `list_trash`, `description_suggestions { q?, limit? }` |
| Journal | `project_journal { project_id, query? }`, `add_attachment { entry_id, filename, data_base64 }`, `get_attachment { id }` → `{ meta, data_base64 }`, `delete_attachment`, `restore_attachment` |
| Goals | `list_goals`, `create_goal`, `update_goal`, `delete_goal`, `goals_progress` |
| Reports | `analytics_report { query? }`, `export_csv { query? }` → string, `export_csv_file { query?, path? }` → `{ path, bytes }` (defaults to Downloads) |
| Settings | `get_settings`, `put_settings { update }` (`SettingsUpdate`, with optional `expected_revision`) |
| Backup | `export_backup`, `import_backup { bundle }`, `create_local_backup`, `list_local_backups`, `restore_local_backup { file_name }` |
| Watch (local) | `wear_snapshot`, `wear_action { req }` |
| Sync | `sync_status`, `sync_now`, `sync_login { server_url, email, password }`, `sync_set_tokens { server_url, access_token, refresh_token? }`, `sync_logout`, `sync_set_interval { seconds }` |
| Wear OS (Android) | `wear_list_watches`, `wear_push_snapshot { snapshot_json? }`, `wear_push_pair_config { server_url?, pairing_code?, ttl_ms? }`, `wear_save_sync_creds { server_url?, access_token? }` |

The Wear OS commands work as follows on Android:

- **`wear_push_snapshot`** without `snapshot_json` builds the snapshot from the local store, in the bridge's `WearSyncProtocol` format.
- **`wear_push_pair_config`** without `pairing_code` asks the server for a fresh six-digit code (`POST /auth/wear-pair/create`).
- **Automatic updates.** After every data change, the phone pushes a fresh snapshot to the watch. Whenever the tokens change, the phone hands them to the bridge so queued watch taps reach the server while the app is closed.

On Linux these four commands reject with `code: "unsupported_on_desktop"`. Use that error to hide the watch UI.

## Android

Prerequisites: Android SDK at `~/Android/Sdk`, an **NDK** (`sdkmanager "ndk;27.2.12479018"`), and JDK 17–21. Install the Rust targets:

```sh
rustup target add aarch64-linux-android armv7-linux-androideabi x86_64-linux-android i686-linux-android
export ANDROID_HOME=~/Android/Sdk NDK_HOME=~/Android/Sdk/ndk/27.2.12479018 JAVA_HOME=~/.jdks/jdk-21.0.12.1+1
```

### 1. Generate the Android project

Run this once, from `apps/desktop`:

```sh
cargo tauri android init
```

This creates `src-tauri/gen/android`, whose application id is `dev.chronoweave.tracker`. It must match the Wear OS app's `applicationId`, and both apps must be signed with the same key.

### 2. Include the Wear bridge module

In `src-tauri/gen/android/settings.gradle.kts`, add:

```kotlin
include(":wear-bridge")
project(":wear-bridge").projectDir = file("../../../../android-wear-bridge/wear-bridge")
```

In `src-tauri/gen/android/app/build.gradle.kts`, add this inside `dependencies { }`:

```kotlin
implementation(project(":wear-bridge"))
```

If AGP warns about `compileSdk = 36`, add `android.suppressUnsupportedCompileSdk=36` to `gen/android/gradle.properties`.

### 3. Add the Kotlin plugin

Copy the plugin next to the generated `MainActivity.kt`:

```sh
cp android-bridge/WearBridgePlugin.kt \
   src-tauri/gen/android/app/src/main/java/dev/chronoweave/tracker/
```

`src/mobile.rs` registers it with `register_android_plugin("dev.chronoweave.tracker", "WearBridgePlugin")`. You don't need to change `MainActivity`. For minified release builds, add this to `gen/android/app/proguard-rules.pro`:

```
-keep class dev.chronoweave.tracker.WearBridgePlugin { *; }
-keep class dev.chronoweave.tracker.*Args { *; }
```

### 4. Allow cleartext for a LAN `http://` server

This is needed for a server such as `http://10.0.0.88:4311`. Add `res/xml/network_security_config.xml` with a `<domain-config cleartextTrafficPermitted="true"><domain includeSubdomains="false">10.0.0.88</domain></domain-config>`, and reference it from the manifest's `<application android:networkSecurityConfig=…>`. Use `https://` for anything public.

In `dataExtractionRules`, exclude `sharedpref/chronoweave_wear_bridge_secure.xml` from backup (see `apps/android-wear-bridge/INTEGRATION.md` §2).

### 5. Run and build

Steps 1–4 are already done in the checked-in `src-tauri/gen/android`; do not re-run `android init` over it.
The Tauri CLI is pinned in `apps/desktop/package.json` (`npm ci` there once). The Gradle `rustBuild*` tasks call
`npm run -- tauri android android-studio-script`, which needs that `package.json`.

`beforeBuildCommand` only checks that `apps/web/dist/index.html` exists; it never rebuilds the web client.
To re-bundle the current `apps/web/dist` (outputs land in `dist-native/`, gitignored):

```sh
packaging/scripts/rebundle-web.sh            # Android arm64 release APK + Linux binary/.deb
packaging/scripts/rebundle-web.sh --android  # only the APK
packaging/scripts/rebundle-web.sh --web --linux   # rebuild apps/web/dist first, then the .deb
```

The APK is the release profile (stripped, R8), signed with `~/.android/debug.keystore`, the same certificate
as the Wear OS debug build, which the Wearable Data Layer requires. Manual equivalents, from `src-tauri`:

```sh
npm run tauri -- android dev                                   # device/emulator
npm run tauri -- android build --apk --debug --target aarch64  # ~280 MB, unstripped debug .so
npm run tauri -- android build --apk --target aarch64          # unsigned release, ~33 MB
```

Default sync server: the `get_server_url` command returns the signed-in server, else
`https://pve01.tail70ad2d.ts.net` (override at build time with `CHRONOWEAVE_DEFAULT_SERVER_URL`).
The web client asks for it at boot (`detectTauriServer`); an address typed in the UI takes precedence.

The Rust crate builds for both platforms from the same source:

| Gate | Code |
|---|---|
| `#[cfg(desktop)]` | Tray, single-instance plugin, hide-on-close, `--background` |
| `#[cfg(target_os = "android")]` | JNI plugin registration and calls |

The local engine, sync worker, notifications and long-timer monitor are shared.

## Tests

```sh
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml
```

- **Unit tests.** They cover the local engine (first run, identity recovery, multi-timers, backups and CSV), the sync rounds against an in-process server store, config privacy, URL normalization, SSE parsing, tray labels, notifications, and the watch snapshot format. The sync rounds cover adoption, two-device convergence, last-writer-wins in both directions, deletions, and idempotent replay.
- **`tests/http_sync.rs`.** It starts the real `tracker-server` on `127.0.0.1:0`. Two devices log in, a running timer reaches the other device through push, SSE and pull, and a pause comes back. It also covers transparent token refresh, a wear pairing code, logout, and the offline/unreachable path.
