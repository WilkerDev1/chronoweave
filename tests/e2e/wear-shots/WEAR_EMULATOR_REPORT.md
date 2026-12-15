# ChronoWeave Wear OS — Live Emulator ↔ pve01 E2E Report

**Date:** 2026-12-15 (UTC) · **Device:** `chronoweave_wear_round` (emulator-5554, Wear OS 5 / Android 14, 454×454 round) · **App:** `dev.chronoweave.tracker` 0.1.0 (installed 13:23 local) · **Server:** `http://10.0.0.160:4311` (pve01)

## Verdict: BLOCKED. Only steps 1 and 2a were done.

The watch UI could not be driven, for two reasons outside the app:

1. **Device lock.** The agent-device session `t3-87d5926b3c65254d770ef627` (owned by the parent orchestrator thread) held `emulator-5554` the whole time. `open dev.chronoweave.tracker --relaunch --wait 90000` and a second `--wait 60000` both returned `DEVICE_IN_USE`. Device rules forbid closing or reusing another thread's session, so no taps, pairing or navigation happened.
2. **pve01 went offline at about 17:30 UTC.** At 17:26 UTC the server was healthy, and seeding plus ping/HTTP checks from inside the emulator all passed. By about 17:31 UTC, `/health` and every authenticated route timed out, and ICMP to `10.0.0.160` showed 100 % loss. It was still down at 17:42 UTC. Around the same time the emulator itself was shut down (`device_list` reports `booted:false`) and T3 restarted. This looks like a host or network restart outside this task.

No source in `apps/wear-os/` was changed, and nothing in `apps/web/**` was touched.

## Step 1: server seed (PASS, at 17:26 UTC)

Done with a stdlib Python script against `/api/v1`. Every call returned 201, or 200 for the pause.

| Item | Result |
|---|---|
| Account | `wear-demo-<8hex>@example.com`, tz `America/Santo_Domingo` |
| Projects | `Diseño ChronoWeave` #943B20, `Ingeniería Rust` #165879 |
| Quick activities (all `pinned_to_wear: true`) | Deep Work #943B20, Código Rust #165879, Estudio #315F4B, Lectura #765000 |
| Goals | `Foco diario` daily 4 h, `Semana 20h` weekly 20 h, scope `all` |
| Completed entry | Estudio, 1 h 15 m, ending 1 h ago |
| Active timer A | Deep Work, **running**, started 42 m ago (`exclusive:false`) |
| Active timer B | Código Rust, started 18 m ago, then **paused** |
| `GET /timers` | Returned both concurrent timers (running + paused) |
| Wear pairing code | `POST /auth/wear-pair/create` → 201, 6-digit code, TTL 300 s, **now expired** |

Expected daily-goal progress at seed time: 1 h 15 m + 42 m ≈ 2 h ≈ 49 % of 4 h.

## Step 2a: emulator → server reachability (PASS, before the outage)

From `adb -s emulator-5554 shell`:
- `ping 10.0.0.160`: 2/2 replies, about 3 ms RTT.
- Raw HTTP `GET /health` to `10.0.0.160:4311`: `HTTP/1.0 200 OK`.

So the emulator reaches the pve01 LAN address directly, with no `adb reverse` or `10.0.2.2` workaround needed.

## Screenshot inspection

| File | Status |
|---|---|
| [`01-deck-unpaired.png`](./01-deck-unpaired.png) | ✅ Captured via `device_screenshot` (read-only view while the parent held the session) |
| `02-pairing-settings.png` | ❌ Not captured (device locked, then server and emulator offline) |
| `03-deck-active-multi.png` | ❌ Not captured |
| `04-timer-detail.png` | ❌ Not captured |
| `05-bezel-time-scrubber.png` | ❌ Not captured |
| `06-radial-dial.png` | ❌ Not captured |
| `07-goals-dial.png` | ❌ Not captured |

Pixel checks on `01-deck-unpaired.png` (454×454):
- Pure OLED black outside the content: all four corners and the edge midpoints are `#000000`. ✅
- Violet/purple (hue 252°–317°, S > 0.25, V > 0.2): **0 pixels**. ✅
- Layout: time `1:28`, `Favorites` header, goal chip `0m`, offline (wifi-off) chip, `Pair watch` pill, and the Mineral Sage `Favorites` EdgeButton. No text is clipped by the round mask. ✅
- ⚠️ **To re-check:** the EdgeButton label is nearly invisible. The text pixels are about `#93C1A6` on a `#A5D3B7` fill. In code the content color is `onSecondary = #0D3727` (`ui/theme/Theme.kt:31`), which would be dark and readable. So this frame was most likely caught mid-animation while the parent thread was driving the screen. It is **not confirmed as a bug**. Re-shoot when the UI is idle.

## Logcat

`logcat -b crash` was empty, and there were no `FATAL` or `AndroidRuntime` entries for `dev.chronoweave.tracker` up to 17:28 UTC. Only routine `artd` dex-opt messages after the install. ✅

## Server sync verification (`GET /wear/snapshot`)

❌ **Not verified.** The first attempt was made just after the outage began and timed out.

## To finish the run

1. Confirm pve01 / `10.0.0.160:4311` is back (`curl http://10.0.0.160:4311/health`).
2. Boot `chronoweave_wear_round`, and make sure no other thread holds its agent-device session (or have the parent release `t3-87d5926b…`).
3. Re-seed, since the demo account's active timers have kept running. Mint a **fresh** pairing code (300 s TTL), then follow scenario steps 2–3 to capture 02–07 and verify that `/wear/snapshot` reflects the pause/resume taps from the watch.
