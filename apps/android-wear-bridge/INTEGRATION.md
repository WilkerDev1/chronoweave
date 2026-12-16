# ChronoWeave Wear bridge: integration

`apps/android-wear-bridge/wear-bridge` is an Android library. It connects the ChronoWeave phone app (Tauri 2 Android) to the Wear OS app (`apps/wear-os`) over the Wearable Data Layer, which runs over Bluetooth. The watch therefore needs no Wi-Fi or LTE.

```
 Galaxy Watch 6 Classic                    Phone (Tauri 2 app + this library)                tracker-server
 ───────────────────────                   ───────────────────────────────────               ──────────────
 /chronoweave/action        ── Message ──▶ ChronoWearPhoneListenerService
 /chronoweave/request_sync  ── Message ──▶   dedup (client_action_id) → FIFO queue ── POST /api/v1/wear/action ─▶
                                             (offline: kept + WorkManager retry)   ◀─ snapshot ───────────────────
 /chronoweave/snapshot      ◀─ DataItem ──   putDataItem (< 4 KiB, acks + stale)   ── GET  /api/v1/wear/snapshot ─▶
 /chronoweave/pair_config   ◀─ Message ──  WearBridgeManager.pushPairConfigToWatch
```

## 1. Wire it into the Tauri Android project (5 lines)

These steps assume Tauri's generated project lives at `apps/desktop/src-tauri/gen/android`.

**`gen/android/settings.gradle.kts`**, add:

```kotlin
include(":wear-bridge")
project(":wear-bridge").projectDir = file("../../../../android-wear-bridge/wear-bridge")
```

**`gen/android/app/build.gradle.kts`**, inside `dependencies { }`:

```kotlin
implementation(project(":wear-bridge"))
```

**`gen/android/app/src/main/java/<your/app/id>/MainActivity.kt`**, after sign-in or in `onCreate` once a session exists:

```kotlin
dev.chronoweave.wearbridge.WearBridgeManager.savePhoneSyncCredentials(this, serverUrl, accessToken)
dev.chronoweave.wearbridge.WearBridgeManager.flushPendingActions(this)
```

You don't need to change the manifest. The library's manifest merges in `ChronoWearPhoneListenerService`, the `INTERNET` and `ACCESS_NETWORK_STATE` permissions, and WorkManager. Its `wear.xml` advertises the `chronoweave_phone_app` capability.

The module applies `com.android.library` and `org.jetbrains.kotlin.android` without versions, so it picks up the AGP and Kotlin plugin versions from Tauri's root `buildscript` classpath. The code compiles with Kotlin 1.9 (Tauri's template) and Kotlin 2.x.

This wiring was tested against a host project shaped like Tauri's template: AGP 8.5.1, Kotlin 1.9.25, an app with `compileSdk = 34`, and Gradle 8.13. `:app:assembleDebug` succeeds and the merged manifest contains the listener service. Older AGP versions print a warning that `compileSdk = 36` is unsupported. It's harmless; to silence it, add `android.suppressUnsupportedCompileSdk=36` to `gen/android/gradle.properties`.

## 2. Requirements you must meet

1. **The phone and the watch must use the same `applicationId` and signing key.** Play Services delivers Data Layer messages only between apps with the same package name and certificate. Both use `dev.chronoweave.tracker`: the Tauri `identifier` on the phone and `applicationId` in `apps/wear-os/app/build.gradle.kts` (its Kotlin `namespace` stays `dev.chronoweave.wear`). Sign both apps with the same keystore, including the debug keystore during development.
2. **Capabilities.** The phone advertises `chronoweave_phone_app` (this library's `wear.xml`); the watch looks for it. The watch advertises `chronoweave_wear_app` (`apps/wear-os/.../res/values/wear.xml`); `listConnectedWatches()` uses it to report `has_app`, and pair configs go to these watches first.
3. **An `http://` server needs cleartext allowed for that host.** `ServerUrlPolicy` accepts `http://` only for loopback, private LAN, CGNAT/Tailscale and `.local` hosts. Any other host must use `https://`. For a LAN `http://` server, the host app must also allow cleartext for that domain in its `network_security_config`.
4. **Exclude the credentials file from backup (recommended).** Exclude `sharedpref/chronoweave_wear_bridge_secure.xml` in `dataExtractionRules` or `fullBackupContent`. A restored copy can't be decrypted anyway, because the AES-GCM key lives in the Android Keystore. The bridge detects this, treats the credentials as absent, and the app saves them again after sign-in.
5. **Call `clearPhoneSyncCredentials(context)` on sign-out.** It forgets the token, the offline queue and the cached snapshot.

## 3. Phone API (`WearBridgeManager`)

Every call that returns a Play Services `Task` runs on the bridge's background thread. You can call these from the main thread and attach `addOnSuccessListener` or `addOnFailureListener`.

| Call | Result |
|---|---|
| `pushSnapshotToWatch(ctx, snapshotJson)` | `Task<Int>`: encoded bytes (always under 4096). It also caches the snapshot for offline serving. |
| `pushPairConfigToWatch(ctx, serverUrl, pairingCode[, ttlMs])` | `Task<Int>`: the number of watches reached. A six-digit code is sent as `pairing_code`; anything else as `scoped_token`. TTL is clamped to 30 s–15 min (default 5 min). |
| `listConnectedWatches(ctx)` | `Task<List<WatchNode>>`: `id`, `displayName` (e.g. "Galaxy Watch6 Classic (A1B2)"), `isNearby`, `hasChronoWeaveApp`. `watchesToJson(list)` gives `[{id, display_name, is_nearby, has_app}]`. |
| `savePhoneSyncCredentials(ctx, serverUrl, accessToken)` | Synchronous. Encrypts the token with AES-256-GCM using an Android Keystore key, then schedules a flush of queued actions. Throws `IllegalArgumentException` for a bad or insecure URL. |
| `flushPendingActions(ctx)` / `pendingActionCount(ctx)` | Retries the offline queue now / returns the number of queued actions. |
| `clearPhoneSyncCredentials(ctx)` | Sign-out. |

### Optional: expose the API to the webview as a Tauri plugin

This is a sketch and has not been built here. Inside `gen/android/app` (or a dedicated Tauri plugin crate), add a class like this:

```kotlin
@InvokeArg class SnapshotArgs { lateinit var snapshotJson: String }

@TauriPlugin
class WearBridgePlugin(private val activity: Activity) : Plugin(activity) {
    @Command fun pushSnapshot(invoke: Invoke) {
        val args = invoke.parseArgs(SnapshotArgs::class.java)
        WearBridgeManager.pushSnapshotToWatch(activity, args.snapshotJson)
            .addOnSuccessListener { invoke.resolve(JSObject().put("bytes", it)) }
            .addOnFailureListener { invoke.reject(it.message) }
    }
    @Command fun listWatches(invoke: Invoke) {
        WearBridgeManager.listConnectedWatches(activity)
            .addOnSuccessListener { invoke.resolve(JSObject().put("watches", JSArray(WearBridgeManager.watchesToJson(it)))) }
            .addOnFailureListener { invoke.reject(it.message) }
    }
}
```

Register it from Rust with `api.register_android_plugin("dev.chronoweave.wearbridge", "WearBridgePlugin")` inside a `tauri::plugin::Builder::setup`. Adjust the package name to wherever you put the class.

## 4. Wire protocol (`protocol/WearSyncProtocol.kt`)

The protocol file has no Play Services or Android framework dependencies, apart from `org.json`. The Wear OS app parses the same schema with kotlinx.serialization in `apps/wear-os/app/src/main/java/dev/chronoweave/wear/sync/Protocol.kt`. Both modules have a `CanonicalContractTest` with byte-identical JSON fixtures, and the watch's copy fails if the bridge's fixtures, capability or DataItem key drift.

| Path | Transport | Direction | Payload |
|---|---|---|---|
| `/chronoweave/snapshot` | DataItem. Key `snapshot_json` holds UTF-8 JSON bytes; `pushed_at_ms` forces a change event. | phone → watch | `WearSnapshot`, strictly under 4096 B |
| `/chronoweave/action` | Message | watch → phone | `{client_action_id, action: start\|pause\|resume\|stop\|adjust, quick_activity_id?, entry_id?, entry_client_ref?, adjust_delta_secs?, focus_target_secs?, client_ts_ms}` |
| `/chronoweave/request_sync` | Message | watch → phone | empty, or `{reason?, client_ts_ms?}` |
| `/chronoweave/pair_config` | Message, never a DataItem, so it isn't persisted or replicated | phone → watch | `{v, server_url, kind: pairing_code\|scoped_token, credential, issued_at_ms, expires_at_ms}` |

Each action type requires certain fields:

- **`start`** needs `quick_activity_id` (or `entry_id` to restart an entry). It may carry `focus_target_secs` (1–86400).
- **`pause`, `resume`, `stop`** need `entry_id`, or `entry_client_ref` for an entry the watch created offline (the `client_action_id` of that `start`).
- **`adjust`** needs `entry_id` or `entry_client_ref`, and a non-zero `adjust_delta_secs` within ±86400.

`client_action_id` must match `[A-Za-z0-9_-]{8,64}`. Generate a UUID once per user tap and reuse it on every retry.

### Snapshot shape

```json
{
  "v": 1,
  "server_time_ms": 1765800000000,
  "today_total_ms": 5400000,
  "daily_goal_target_ms": 21600000,
  "active_timers": [
    { "entry_id": "uuid", "name": "Deep Work", "color": "#943B20", "state": "running",
      "elapsed_ms": 1200000, "accumulated_ms": 600000, "running_since_ms": 1765799400000,
      "quick_activity_id": "uuid", "client_ref": "watch-start-0001" }
  ],
  "quick_activities": [{ "id": "uuid", "name": "Deep Work", "color": "#943B20", "icon": "target" }],
  "goals_summary": [{ "id": "uuid", "name": "Meta diaria", "actual_ms": 5400000, "target_ms": 21600000, "pacing": "on_track" }],
  "acked_action_ids": ["action-id-1"],
  "stale": false,
  "pending_phone_actions": 0
}
```

- **`elapsed_ms`** is exact as of `server_time_ms`. While a timer is `running`, the watch adds `now - server_time_ms`. `accumulated_ms` and `running_since_ms` are the raw server clock; if `elapsed_ms` is missing, both parsers derive it from them.
- **`client_ref`** is the `client_action_id` of the watch `start` that created the entry. The watch uses it to swap its local id for the server id.
- **`pacing`** is `on_track`, `ahead`, `behind` or `met`.
- **`acked_action_ids`, `stale` and `pending_phone_actions`** are stamped by the phone. Every optional field (these three, `client_ref`, `daily_goal_target_ms`, `icon`, `pacing`, `truncated`) may be omitted.
  - Once an id appears in `acked_action_ids` on a fresh snapshot, the watch deletes that action from its outbox.
  - On a `stale: true` snapshot the server couldn't be reached and the phone served its cached copy. The watch stops resending acked actions but keeps replaying them on screen until a fresh snapshot reports `pending_phone_actions: 0`.
- **Legacy keys are still read:** `phone_pending_actions`, goal `progress_ms`, and the server's compact timer keys `id`, `title` and `color_hex`.
- **The size bound** is enforced by `WearSnapshot.encodeBounded()`. It trims in this order until the payload fits: the redundant `accumulated_ms`/`running_since_ms`, icons and long names, older acks, quick activities and goals from the end of the list, and only then trailing active timers. It never reorders entries or changes their state.

### Delivery semantics on the phone

1. Invalid payloads are dropped.
2. A `client_action_id` seen in the last 7 days (up to 512 ids, persisted) isn't forwarded again. The phone re-sends the snapshot so the watch gets its ack.
3. New actions go to the end of a persisted FIFO queue (max 200). The queue is drained in order, so a `pause` always reaches the server before a later `stop`.
4. How the queue reacts to each server response:

   | Server response | Effect |
   |---|---|
   | 2xx | Delivered. |
   | Network error, 408, 425, 429 or 5xx | The action stays queued. WorkManager retries when a network is available (exponential backoff from 30 s). |
   | 401 or 403 | The action stays queued until `savePhoneSyncCredentials` is called again. |
   | Any other 4xx | The server rejected the action permanently. It is dropped. |

5. After each round the watch receives the freshest snapshot. That is the `POST` response if it returned one, otherwise a `GET`, otherwise the cached copy marked `stale`.

### Flagship extensions (W1, additive `v=1`)

Every field below is optional, read **and written back** by the bridge (`CanonicalContractTest`, `FlagshipBridgeTest`):

| Where | Field | Bridge behaviour |
|---|---|---|
| root | `wear_caps` | Server value masked with `BRIDGE_WEAR_CAPS = 3` (bit 0 `assign`/`title`/`note`, bit 1 `offline` replays). Omitted while the phone has no sync credentials. |
| `active_timers[]` | `project_id`, `tag_ids`, `revision` | Kept verbatim, also when trimming; an empty `tag_ids` stays `[]`. |
| `goals_summary[]` | `scope`, `until_ms` | `GoalScope` JSON; an unknown scope reads as absent, never as `all`. |
| root | `hilo` | «El hilo del día». Malformed tuples or dangling indices drop the whole object. |
| root | `rejected_action_ids` | Stamped by the bridge: permanent refusals (4xx, unknown action, invalid payload with a usable id). Prevails over `acked_action_ids`, which still lists the id as a transport ack. |

Actions: `assign` (exactly one of `project_id`, `clear_project: true`, `add_tag_id`, `remove_tag_id`), `title` (`text` ≤ 80 chars), `note` (`text` ≤ 240 chars), each with exactly one of `entry_id` / `entry_client_ref`; `if_revision` is required for a title or project change on an `entry_id`. `offline: true` keeps the original `client_ts_ms` (≤ 30 days). The bridge also adds `offline: true` itself to a gesture it held longer than the server's 10-minute window when the cached server snapshot advertises bit 1. `client_action_id` is 1..64 of `[A-Za-z0-9_-]`.

`encodeBounded()` publishes at most 4095 bytes, measured on the final serialization: first `hilo` alone shrinks (marked and recent blocks kept, dictionary and indices rebuilt, `cut = 1`) or is omitted, then the usual trimming with `truncated = true`; acks of the current gesture, rejections, references and timers outlive catalogs.

## 5. Server contract expected from `tracker-server`

- `POST /api/v1/wear/action`
  - Headers: `Authorization: Bearer <token>`, `Idempotency-Key: <client_action_id>`.
  - Body: the action JSON above. The phone and the watch's direct path send exactly the same body.
  - Must be idempotent on `client_action_id`.
  - Respond `200` with either the snapshot or `{ "snapshot": {…} }`.
- `GET /api/v1/wear/snapshot`
  - Headers: `Authorization: Bearer <token>`.
  - Respond `200` with the snapshot. The server may leave out the phone-stamped fields.
- `POST /api/v1/auth/wear-pair/exchange`
  - Body `{"code": "123456"}`. The watch exchanges a six-digit code for its own wear-scoped tokens, either typed on the watch or pushed by the phone in `/chronoweave/pair_config`. The server also accepts `POST /api/v1/wear/pair` with `code` or `pairing_code`.

The bridge never follows HTTP redirects, so the bearer token is never sent to another origin. It reads at most 256 KiB of each response.

## 6. Build and test the module standalone

Gradle 8.13 can't run on the system's JDK 27. Use JDK 17–21, for example Android Studio's bundled one or `~/.jdks/jdk-21*`:

```sh
cd apps/android-wear-bridge
JAVA_HOME=~/.jdks/jdk-21.0.12.1+1 ./gradlew :wear-bridge:testDebugUnitTest :wear-bridge:assembleRelease
```

`local.properties` (gitignored) must point `sdk.dir` at `/home/ishiro/Android/Sdk`.
