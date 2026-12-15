# ChronoWeave Android: emulator QA report

- **Date:** 2026-12-15, 16:20–16:34 (America/Santo_Domingo)
- **Device:** `chronoweave_phone_api36` (`emulator-5554`), Android 16, 1080×2400. ABIs: `x86_64,arm64-v8a`. The arm64 support comes from the emulator's native-bridge translation.
- **Package:** `dev.chronoweave.tracker`
- **Server:** `https://pve01.tail70ad2d.ts.net`, the app's default. The emulator resolves MagicDNS and the app shows "Conectado."

## Test account to delete on pve01

| Field | Value |
|---|---|
| Email | `qa-android-20261215@chronoweave.test` |
| Name | QA Android |
| Password | `QaAndroid-2026!` |
| Data | One 1 h entry from 15:31 to 16:31 with no description. Two live timers that were left open: Deep Work (paused) and Coding (running). |

## Verdict

| # | Check | Result |
|---|---|---|
| 0 | `dist-native/chronoweave-android-arm64.apk` installs on the x86_64 emulator | ✅ Installs. No `INSTALL_FAILED_NO_MATCHING_ABIS`, because the image translates arm64. |
| 0b | **The release APK launches** | ❌ **BLOCKER: it crashes on startup.** See below. |
| 1 | Auth screen: M3 look, no violet, no raw errors, pve01 is the default server | ✅ Tested on a fresh x86_64 debug build. Screenshot: `01-android-auth.png`. |
| 2 | Register on pve01, then land on the Timers deck | ✅ |
| 3 | Two timers running at once, then one paused | ✅ The deck shows "2 activos" and "1 en marcha, 1 en pausa". *Tiempo único* and *Suma* are both shown. Screenshot: `02-android-deck.png`. |
| 4 | `Iniciar` → `Registro` opens the CircularTimeDial | ✅ 24 h dial with start and end handles, 1 h 00 min, 15:31 → 16:31, time zone label, and 12 h/24 h and 5/15 min chips. Saving the entry works. Screenshot: `03-android-dial.png`. |
| 5 | Agenda | ✅ "Plan y real" view. The new entry appears in the *Real* column, with a now-line. Screenshot: `04-android-calendar.png`. |
| 6 | Bitácora | ✅ Shows 3 results: the two live timers and the logged entry. Screenshot: `05-android-journal.png`. |
| 7 | Metas | ✅ Empty state is shown. Screenshot: `06-android-goals.png`. |
| 8 | Reportes | ✅ Shows 1 h 02 min across 3 entries, plus the focus, streak and chart cards. Screenshot: `07-android-reports.png`. |
| 9 | Logcat for the debug build session (PID 8030) | ✅ The crash buffer is empty. There is no `FATAL`, no Rust panic, and no `Uncaught` or JS error. Only normal emulator noise appears: MESA, HWUI, and the Bluetooth permission warning from cr_media. |

## 🚨 Blocker: the release APK crashes on launch

`dist-native/chronoweave-android-arm64.apk` (16:06) installs and then dies before the WebView is created:

```
FATAL EXCEPTION: main  Process: dev.chronoweave.tracker
java.lang.RuntimeException: Unable to get provider androidx.startup.InitializationProvider:
  RuntimeException: Failed to create an instance of class androidx.work.impl.WorkDatabase.canonicalName
    at androidx.work.WorkManagerInitializer.b(r8-map-id-…)
```

The `LocalNotificationRestoreReceiver` for `BOOT_COMPLETED` crashes the same way. The full excerpt is in `release-apk-crash.log`.

**Likely cause:** the release build type sets `optimization { enable = true }`, which runs R8 (`gen/android/app/build.gradle.kts`). The APK bundles `androidx.work:work-runtime 2.9.1` and `androidx.room:room-runtime 2.5.0`, which come in through Tauri's notification plugin. R8 strips or renames `WorkDatabase_Impl` or its no-arg constructor, so Room can't create it by reflection.

**Evidence:** the debug (non-minified) APKs start fine, both the old arm64 one and the new x86_64 one. Only the minified release build crashes.

**Suggested fix (not applied, since it's outside QA scope):**

1. Add this to `apps/desktop/src-tauri/gen/android/app/proguard-rules.pro`:
   ```
   -keep class * extends androidx.room.RoomDatabase { <init>(); }
   -keep class androidx.work.impl.WorkDatabase_Impl { *; }
   ```
2. Or force a newer `androidx.work:work-runtime` (2.10.x), which brings Room 2.6+ with correct consumer rules.

After either change, rebuild the release APK and launch it once before shipping.

## Build used for the UI pass

The 13:55 arm64 debug APK predates `DEFAULT_SERVER_URL` and showed `tauri.localhost` as the server, so it wasn't representative. I built a test-only APK from current sources instead:

```
cd apps/desktop/src-tauri && ANDROID_HOME=… NDK_HOME=…/ndk/27.2.12479018 JAVA_HOME=~/.jdks/jdk-21.0.12.1+1 \
  npx @tauri-apps/cli@2 android build --apk --debug --target x86_64
→ gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk (lib/x86_64 only)
```

No tracked files changed. `dist-native/` was not touched. Note that this build includes whatever the other agents had in `apps/web/src` at about 16:25.

## Android, WebView and safe-area findings

1. **The bottom nav overlaps the gesture bar (medium).** The system gesture pill (y≈2368) sits over the bottom-nav labels, right under "Bitácora". It is also tight against the bottom of the sheet's primary button (`Iniciar` / `Registrar`). The nav and the sheet footer need `padding-bottom: env(safe-area-inset-bottom)`, or the Android navigation-bar inset passed into CSS. Note that edge-to-edge WebViews on Android 15/16 often report `env()` as 0 unless the host forwards insets. Visible in 02, 03, 04, 05, 06 and 07.
2. **The top inset is handled.** The status bar doesn't overlap anything, and headers start about 150 px down with comfortable padding.
3. **The mini-player picks the paused timer (low, UX).** On Agenda, Bitácora, Metas and Reportes it shows *Deep Work (paused)* "+1" even though *Coding* is the one running. Showing the running timer first seems more useful. See 04–07.
4. **"Mejor en el rango: 1 días" (low, copy).** Should be singular: "1 día". See 07.
5. **The Bitácora search placeholder is clipped (low).** "Buscar en descripciones y nota…" is cut off at phone width. See 05.
6. **The password eye toggle sits outside the input (nit).** This makes the password field narrower than the email field. See 01.
7. **Agenda header range vs the visible days (nit).** The header says "14–18 dic" (work week), Reportes says "14–20 dic", and only Tue/Wed are visible on the phone. This may be intentional, but the two ranges don't match.
8. **Accessibility (nit):** the segmented toggles (`En vivo`/`Registro`/`Plan`) report `selected:false` to TalkBack even when they are visually active. They probably need `aria-pressed` or `aria-selected`. The Iniciar sheet also collapses 17 of its 22 nodes into unlabeled helper groups.
9. **Coverage gap in logcat:** Tauri Android doesn't forward WebView `console.*` to logcat by default. So "no JS errors in logcat" only covers native-level reports. A remote DevTools session (`chrome://inspect`) would be needed to fully rule out console errors.

## Files

All in `/home/ishiro/Proyectos/2_Personales/tracker/tests/e2e/android-shots/`:

- `01-android-auth.png`
- `02-android-deck.png`
- `03-android-dial.png`
- `04-android-calendar.png`
- `05-android-journal.png`
- `06-android-goals.png`
- `07-android-reports.png`
- `release-apk-crash.log`
- `ANDROID_EMULATOR_REPORT.md`
