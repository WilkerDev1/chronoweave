# ChronoWeave Wear OS: live emulator QA against pve01

**Date:** 2026-12-15 · **Device:** AVD `chronoweave_wear_round` (emulator-5554, Wear OS 5 / Android 14, 454×454 round) · **App:** `dev.chronoweave.tracker` 0.1.0 debug · **Server:** `https://pve01.tail70ad2d.ts.net` (Tailscale)

## Verdict: PASS, after 7 fixes

Every functional check passed on the final build. QA found three functional bugs that were not visible in the earlier report: the elapsed clock froze, Stop and Confirm were invisible on the detail screen, and Unpair kept the old account's queued actions. All are fixed. Unit tests: **34/34 pass** (32 before this run).

The emulator resolved `pve01.tail70ad2d.ts.net` directly (ping ~70 ms, TLS OK), so no forwarder and no `adb reverse` were needed.

## Code changes (`apps/wear-os/` only)

| # | Change | Where |
|---|---|---|
| 1 | `DEFAULT_SERVER_URL` is now `https://pve01.tail70ad2d.ts.net`. A bare `*.ts.net` host typed into the URL field now normalises to `https://`; bare LAN hosts still get `http://`. Comments updated. | `app/build.gradle.kts:21`, `sync/DirectSyncClient.kt:93`, `res/xml/network_security_config.xml:2`, `ui/settings/PairingSettingsScreen.kt:75` |
| 2 | **Faded EdgeButton label (01).** The real cause was neither a disabled button nor a frame caught mid-animation. The in-list "Pair watch" pill reached into the EdgeButton zone, so `ScreenScaffold` shrank the EdgeButton (62 px instead of ~110 px), and Wear M3 fades the label of a shrunken EdgeButton. Now, when unpaired with no favourites or timers, the EdgeButton is an enabled copper **Vincular / Pair** (primary/onPrimary) that opens pairing. The duplicate in-list pill is dropped and the header reads "Sin vincular / Not paired". Paired, it stays sage (secondary) with an explicit `onSecondary` label. | `ui/deck/DeckScreen.kt:112` (`pairCta`), `:130`, `:205` |
| 3 | **Frozen elapsed clocks (found in QA).** `SwipeDismissableNavHost` keeps the destination lambdas, and they had captured `now`, `s` and `syncing`. The 1 Hz tick did run, but screens only updated when something else rebuilt the graph; `gfxinfo` showed 0 frames over 5 s while a timer ran. They are now read through `rememberUpdatedState` inside each destination. | `ui/MainActivity.kt:156` |
| 4 | **Stop and Confirm invisible on the detail screen; Start on the dial (found in QA).** `ScrollInfoProvider(rememberScrollState())` reports `lastItemOffset = 0` (checked in the library bytecode), so `ScreenScaffold` collapses the EdgeButton to 0 px. That made it impossible to stop a timer, or to commit a bezel adjustment, from the detail screen. The new `FixedScreenScrollInfo` reports all the space as free. The detail column was then tightened (Pause 48 dp, bottom padding 62 dp) so the Pause/Adjust row no longer overlaps Stop. | `ui/components/FixedScreenScrollInfo.kt:13` (new), `ui/detail/TimerDetailScreen.kt:96`, `:143`, `ui/dial/RadialDialScreen.kt:116` |
| 5 | **Radial dial nodes hidden (06).** With 4 favourites, node 0 sat under TimeText and node 2 under the Start EdgeButton, even when selected. Nodes now spread over the visible rim arcs (22°–120° and 240°–338°), and hit-testing measures distance to the nearest real node. | `ui/dial/RadialDialScreen.kt:67`, `:74` |
| 6 | **Activity dot contrast.** Web palette colours such as `#943B20` on `primaryContainer #763015` were nearly invisible. They are now lifted toward white, keeping the hue, until WCAG luminance ≥ 0.25. | `ui/theme/ChronoPalette.kt:62`, `ui/components/TimerVisuals.kt:32` |
| 7 | **Pairing screen order (02).** When unpaired, the pairing section (code, Pair, hint, server URL) now comes first. Before, the copper "Sync now", which cannot work unpaired, was the main action and the code field was below the fold. | `ui/settings/PairingSettingsScreen.kt:138`, `:261` |
| 8 | **Weekly goal labelled "Today".** The server's `goals_summary` has no `period`, so every goal fell back to DAY. The watch now records `periodKnown` and hides the period label instead of showing a wrong one. | `data/Models.kt:77`, `sync/Protocol.kt:299`, `ui/goals/GoalsDialScreen.kt:89` |
| 9 | **Unpair leaked account data (found in QA).** Unpair cleared only the tokens. Timers, favourites, goals, the Ongoing notification and the **queued offline actions** stayed, and those actions would have been sent to the next account paired. `WearState.signedOut()` now keeps only `serverUrl` and `privacyMode`, then refreshes the glance surfaces. | `data/Models.kt:141`, `ui/MainViewModel.kt:98` |

New or updated tests: `BezelAndTimeMathTest.kt:78` (ts.net URL), `:65` (no dial node under TimeText or EdgeButton, round-trip hit test), `:83` (activity colour lift), `OfflineQueueTest.kt:72` (unpair drops queue and account data), `CanonicalContractTest.kt:121` (`periodKnown`).

## Build

`./gradlew :app:testDebugUnitTest :app:assembleDebug :app:assembleRelease`: **BUILD SUCCESSFUL**, 34 tests, 0 failures (TimerEngine 7, BezelAndTimeMath 7, OfflineQueue 7, CanonicalContract 13). `./gradlew --stop` ran after every build.

| APK | Size | Signer SHA-256 |
|---|---|---|
| `apps/wear-os/app/build/outputs/apk/debug/app-debug.apk` | 41,314,753 B (39.4 MiB) | `66af5b3b469d1b31…cb29f053` (machine debug keystore) |
| `apps/wear-os/app/build/outputs/apk/release/app-release.apk` | 4,414,771 B (4.2 MiB, R8) | `66af5b3b469d1b31…cb29f053` (same, matches the phone APK) |

## Screenshots (final build)

| File | Judgement |
|---|---|
| [01-deck-unpaired.png](./01-deck-unpaired.png) | Full-height copper "Pair" EdgeButton with dark text, header "Not paired", no clipping. ✅ |
| [02-pairing-settings.png](./02-pairing-settings.png) | Pairing first, then the 6-digit code; "Pair" is dimmed until a code is entered (intended). ✅ |
| [03-deck-active-multi.png](./03-deck-active-multi.png) | "1 running · 1 paused", goal 60 %, running row with a visible lifted dot. The 2nd row is cut by the round edge, which is normal list scrolling. ✅ |
| [04-timer-detail.png](./04-timer-detail.png) | 1:00:05 fits, Pause 48 dp, Adjust, and a visible full-size Stop EdgeButton with no overlap. ✅ |
| [05-bezel-time-scrubber.png](./05-bezel-time-scrubber.png) | Perimeter arc +10 m, preview 1:10:26, ±1 min / Cancel, copper Confirm EdgeButton. The arc track passes behind TimeText's black backing, which is acceptable. ✅ |
| [06-radial-dial.png](./06-radial-dial.png) | 4 nodes all visible, the selected one ringed, active ones thin-ringed, sage Start. ✅ |
| [07-goals-dial.png](./07-goals-dial.png) | "Foco diario 3:01 / 4:00", Ahead, arc ≈ 75 %, 1/2. No period label, by design (change 8). ✅ |

No violet pixels and no text truncation on the shots above. All touch targets are ≥ 48 dp: Pause/Resume is 48 dp, and the EdgeButtons and pills are larger.

## Functional checks (server truth = `GET /api/v1/wear/snapshot`)

| Check | Result | Evidence |
|---|---|---|
| Pair with a fresh 6-digit code over Tailscale | **PASS** | Code created about 10 s before entry; settings show "Paired"; a sync followed immediately. |
| Start from the watch | **PASS** | Dial → Estudio → Start: the server shows Estudio `running`, and Deep Work stayed running (non-exclusive). Lectura was later started from a deck pill the same way. |
| Pause from the watch | **PASS** | Detail → Pause: the server shows Deep Work `paused`, `accumulated_ms` = 4 246 051. |
| Resume from the watch | **PASS** | Server `running_since_ms` = resume tap time; the ~11 s pause was not counted. |
| Bezel adjust (+10 min) | **PASS** | Server `running_since_ms` moved from 1797356492402 to 1797355892402 (−600 000 ms exactly). |
| Stop from the watch (incl. Undo window) | **PASS** | "Deep Work stopped · Undo" banner; the server dropped the timer after the hold. The other two were stopped the same way, and the server had 0 active timers. |
| Server change reaches the watch | **PASS** | `POST /timers/{id}/pause` on the server, then the app reopened: the deck showed Deep Work "Paused 1:17:01". By design the watch syncs on open (30 s throttle), on a phone push, or on Sync; it does not poll. |
| Offline tap, then reconnect (airplane + Wi-Fi off) | **PASS** | 2 actions taken offline (resume Deep Work, resume Código Rust) showed "2 queued"; the server was unchanged while offline. After reconnecting, the one-shot WorkManager job (2 min initial delay, network constraint) flushed both with the **offline tap times** as `running_since_ms`. Same 3 timer ids; `/entries` later showed exactly 4 entries, so nothing was lost or duplicated. |
| Ongoing notification | **PASS** | With a timer running: `id=4311`, channel `chronoweave_ongoing`, category stopwatch, flags 0x6a, wearable ongoing-activity extension. After the last stop: 0 notifications from the package. After Unpair: 0. |
| Elapsed ticks while visible | **PASS** (after change 3) | 1 frame/s while a timer is visible; before the fix, 0 frames. |
| Ambient | **PASS** | Black frame with h:mm only, "1 running · Lectura 0:02"; 2 frames in 120 s (system once-a-minute update). |
| Background, no polling or wakelocks | **PASS** | With a timer running and the app sent home: 0 frames in 120 s. `dumpsys alarm`: no alarms for the package. `dumpsys jobscheduler`: no jobs (catch-up is cancelled once the queue drains). `dumpsys power`: no app wakelocks; only the system ambient `Window…(draw)` lock once a minute and short `NotificationManagerService:post` locks on state changes. `batterystats` (reset first): only `Wake lock Window:…MainActivity`. Real battery drain can only be measured on the physical watch. |
| Unpair | **PASS** (after change 9) | Deck shows "Not paired", 0 m, copper Pair; notification gone. |
| Crashes | **PASS** | `logcat -b crash`: only the emulator's vendor `android.hardware.sensors-service.multihal` (uid 1000) and nothing from `dev.chronoweave.tracker`. No `FATAL` or `AndroidRuntime` for the app; the `REPLACED … Assuming REMOVED` lines come from reinstalls. |

### How the device was driven

UI was driven with the T3 `agent-device` command from `device_open`, and screens were checked with `device_screenshot`. agent-device has no rotary or bezel input on Android, so **bezel turns only** used `adb shell input rotaryencoder scroll --axis SCROLL,±1`. Ambient was entered with `adb shell input keyevent KEYCODE_SLEEP/WAKEUP`. adb was otherwise used only for install, logcat and dumpsys. The `kaniyomi_api36` AVD was never touched.

## Demo data on pve01

- Account used this run: `wear-demo-7f68810b@example.com` (2 projects, 4 pinned quick activities, daily 4 h and weekly 20 h goals, 4 finished entries, no active timers). The server **seeds 5 default quick activities on registration** (Deep Work, Coding, Study, Meeting, Break; 4 pinned). I unpinned them so the watch showed only the 4 demo favourites.
- **The API has no account-delete endpoint** (`crates/tracker-server/src/lib.rs` routes: register, login, refresh, logout, me, but no delete), so this account **remains**. So does the account from the earlier, blocked attempt (`wear-demo-<8hex>@example.com`; its exact suffix was not recorded). It may still have 2 active timers that have been running since about 17:26 UTC. Deleting either account needs DB access on pve01, which this task did not have.
- No other account was touched. The demo credentials were kept only in a temp file and deleted at the end.

## Remaining issues and suggestions

1. **Server (outside this boundary):** `WearGoalSummary` (`crates/tracker-core/src/api.rs:445`) should include `period` (`daily` / `weekly`) so the watch can label goals "Today" or "This week" again. The watch already parses it.
2. **Server:** consider an account-delete endpoint so demo accounts can be cleaned up through the API.
3. On the deck, the second timer row's Pause/Resume button sits partly past the round edge until scrolled; one QA tap missed it. This is normal list behaviour, but `TimerRow` has no `SurfaceTransformation`, so it is clipped instead of morphing like the pills.
4. The Undo banner (`MainActivity`) overlaps the status pills for its few seconds on screen.
5. Older shots `01-deck-home.png` and `01-deck-idle.png` from earlier attempts are still in this folder and are not part of this run.
