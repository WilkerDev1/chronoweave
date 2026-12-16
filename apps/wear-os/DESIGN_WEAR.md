# ChronoWeave on Wear OS

The watch answers “What is running?” and puts Pause under one thumb. Follow the [shared state model](../../DESIGN.md). Keep the outside of the dial pure black. Use this explicit [Wear Compose Material 3 ColorScheme](https://developer.android.com/reference/kotlin/androidx/wear/compose/material3/ColorScheme) without dynamic recoloring.

```kotlin
import androidx.compose.ui.graphics.Color
import androidx.wear.compose.material3.ColorScheme

val ChronoColors = ColorScheme(
    primary = Color(0xFFFFAF91),
    primaryDim = Color(0xFFF29170),
    primaryContainer = Color(0xFF763015),
    onPrimary = Color(0xFF552009),
    onPrimaryContainer = Color(0xFFFFDCCC),
    secondary = Color(0xFFA5D3B7),
    secondaryDim = Color(0xFF8BB79E),
    secondaryContainer = Color(0xFF254D3B),
    onSecondary = Color(0xFF0D3727),
    onSecondaryContainer = Color(0xFFD0EFDA),
    tertiary = Color(0xFFF7C464),
    tertiaryDim = Color(0xFFDDA94F),
    tertiaryContainer = Color(0xFF594000),
    onTertiary = Color(0xFF412B00),
    onTertiaryContainer = Color(0xFFFFE4AC),
    error = Color(0xFFFFB4AB),
    errorDim = Color(0xFFFF897E),
    errorContainer = Color(0xFF850C12),
    onError = Color(0xFF690005),
    onErrorContainer = Color(0xFFFFDAD6),
    surfaceContainerLow = Color(0xFF201C19),
    surfaceContainer = Color(0xFF26211D),
    surfaceContainerHigh = Color(0xFF302A25),
    onSurface = Color(0xFFF5EAE1),
    onSurfaceVariant = Color(0xFFD4C3B8),
    outline = Color(0xFFAC9B90),
    outlineVariant = Color(0xFF574B43),
    background = Color(0xFF000000),
    onBackground = Color(0xFFF5EAE1),
)
```

Pass ChronoColors to Wear MaterialTheme. Use matching on-colors, including onPrimary on primaryDim. Use outlineVariant only for decoration. Reserve error for failed operations. Display the system clock with curved TimeText, system 12/24-hour format. Use system Roboto with tabular figures (fontFeatureSettings = "tnum"), 30/34sp bold for one elapsed time, 18/22sp semibold for row timers, 15/18sp medium for names and 12/16sp medium for metadata. Respect font scale, moving metadata to the detail view first.

## Round interaction

- Use AppScaffold, ScreenScaffold and TransformingLazyColumn with rotary scrolling. Center the focused chip on the widest chord. Start with 5.2% side insets at the equator and use scaffold content padding at the poles. Keep the first and last rows scrollable into the center. Reserve the top arc for system time and the bottom arc for one EdgeButton. Keep controls at least 48dp square with 4dp gaps.
- Active rows precede pinned favorites. Keep stable IDs and order. A 64dp minimum row has a 20dp status glyph, name and elapsed stack, and a 48dp trailing Pause or Resume target. Leading area opens details. Use separate accessibility actions and no nested buttons. On narrow chords or large type move Pause to detail if two full targets cannot fit. Read the full activity name, state and duration through TalkBack.
- Favorites use 52dp sage pills with Play. Start preserves every other clock. Running uses copper container, steady dot and 16dp corners. Paused uses ochre container, pause bars and 8dp corners. Use the shared fast spatial spring (0.72 damping, 1200 stiffness) and critically damped ink (1.0, 1800). Snap under reduced motion. Never reorder on a tick.
- Home EdgeButton opens Favorites, or Start when idle with one favorite. Detail EdgeButton stops only the named timer, followed by Undo. Show other active count beside the title. Never place Stop next to Pause on a compact row. Pairing accepts six digits as text, masks after entry and handles expired codes with a route back to the companion.

## Glance surfaces

| Surface | Layout and action |
|---|---|
| ProtoLayout Tile, top | Center active count, e.g. “2 running · 1 paused”. With no timers show “Favorites”. |
| Tile, middle | One selected timer name and elapsed hh:mm, or first favorite. Tap opens its detail. Keep the last explicitly selected timer, then fall back to the oldest running one. |
| Tile, bottom | One edge-shaped action, Pause, Resume or Start for that ID. Open the app to execute and acknowledge the action. Revalidate stale state before acting. |
| SHORT_TEXT | Compact elapsed such as “1h 24m”, optional count title; tap opens the deck focused on that clock. Idle shows “Start”; its tap starts one free clock (`start_free`) after revalidating that nothing runs. |
| LONG_TEXT | “Reading · 1h 24m · +2” with state in the content description. Tap opens selected timer. |
| RANGED_VALUE | Daily goal only (`GoalMath.dailyGoal`, live `elapsedNow`), 0–100, clamp fill, show actual elapsed in text and “+excess” in the title. Return no data without a reliable positive goal. |
| MONOCHROMATIC_IMAGE | Single-color play or pause silhouette with accessible state. Respect watch-face tint. |

Use localized durations and plurals. Offer privacy mode with generic names. Provide one Ongoing Activity while any clock runs. Use a stable notification ID, static monochrome icon and tap intent to the deck. Status combines selected running activity, system-managed elapsed time and other running count, e.g. “Reading · 24m · +1”. Provide “2 running” as a short fallback. Rebase elapsed after resume to exclude pauses. Refresh on selection and count changes. End when the last running timer pauses or stops. Keep paused entries available in the app and Tile.

## Battery and feedback

Compute elapsed from persisted intervals and a monotonic anchor while awake. Reconcile after reboot or remote changes. Share one second tick only while the visible foreground timer shows seconds. Stop it when hidden. Use platform time expressions where supported, otherwise show a timestamped snapshot. Refresh Tile and complications on state changes and platform callbacks. Never poll the server per tick or hold a wake lock for display.

In ambient mode remove filled chips, motion, seconds and artwork. Use a small static time and count on black, refresh on ambient minute callbacks, honor low-bit and burn-in insets. Queue offline actions with stable IDs and show pending sync. Never vibrate on ticks, remote changes or retries. Give one light confirmation after a local start, pause or resume, one distinct confirmation on stop and a rejection haptic for failed input. Respect system haptic settings and pair feedback with visible state.

Validate round 192dp and 227dp screens, large fonts, rotary focus, ambient transitions, airplane mode, process recreation and stale Tile actions. Check two concurrent clocks with one paused and confirm only the intended entry changes.

## Galaxy Watch 6 Classic physical rotating bezel

First-class support for hardware rotary bezel detents (`Modifier.rotaryScrollable` / `onRotaryScrollEvent` with active `FocusRequester` per screen, paired with subtle `HapticFeedbackType.TextHandleMove` only on discrete step commits):

- **Deck & Favorites scrolling**: Smoothly scroll `TransformingLazyColumn` with bezel snap-to-center physics so the active chip always sits on the widest horizontal chord without fingers covering the screen.
- **Timer Detail — Bezel Time Scrubber**: Toggle "Adjust time" on a running or paused timer (or in Quick Manual Log) to turn the bezel into a tactile dial: each detent adds/subtracts ±1 min (or tap step toggle for ±5 min). Light the sixty-tick perimeter ring in Copper/Ochre (every fifth tick longer, a solid dot at the head, `0dp` glow) with the live delta; 48dp [−] and [+] step it by touch, and the time pill opens it. The delta reads `+10m` / `-5m` before committing with a single tap on the center or `EdgeButton`.
- **Radial Quick-Start Dial**: Dedicated bezel-driven circular activity picker accessible from Favorites/Home where rotating the bezel highlights pinned favorite activities around the perimeter with a centered live label and one-tap Start/Toggle (without stopping other running clocks).
- **Focus Target & Goals Dial**: Rotate the bezel on the Goals screen to cycle through daily/weekly Temporal Goal progress rings (hugging the outer bezel edge) or dial a quick focus block target (15m / 25m / 45m / 60m / 90m) before starting a timer.
- **Multi-timer focus switch**: When ≥2 timers are active, rotating the bezel on the Deck moves selection cleanly across running and paused timers so one tap controls the focused timer without mis-taps.
- **Battery rule**: Rotary listeners stay active ONLY while the screen is interactive (`LocalLifecycleOwner` resumed) and never register in ambient mode or background services.

## Flagship companion (Front E)

- **Express Start**: the deck shows one accent pill «▶ Inicio rápido · 📚 Lectura» for the first pinned favorite that is not already active — idle or beside running clocks. One tap starts it; nothing else stops.
- **Pomodoro**: reached from the deck chip. The sixty-tick ring hugs the edge with a gap under the clock and unwinds with the time left: accent (Copper Ember by default) for focus, Mineral Sage for breaks, Warm Ochre while paused. Centre: «Enfoque · 1/4», tabular `25:00`, the activity. Idle: the bezel steps 25 / 45 / 50 min (segment tick), the EdgeButton starts. Focus: EdgeButton Pause/Resume, Stop as a centre chip. Breaks: Descansar / Saltar. Uses `/api/v1/pomodoro*` when directly paired; a 404, phone-only pairing or no network falls back to a local countdown linked to a normal timer. Phase ends fire one distinct waveform via a single one-shot alarm (no polling).
- **Emoji marks**: a valid emoji `icon` replaces the color dot in deck rows, detail, the radial dial nodes and the Tile title; anything else (e.g. legacy `"target"`) keeps the dot.
- **Synced accent**: `accent_dark_hex` is used only when `#RRGGBB`, ≥ 5:1 on #000000 and not violet/purple/magenta; otherwise Copper Ember.
- **Haptics**: CLOCK_TICK per bezel detent, SEGMENT_TICK for coarse steps (±5 min, presets, goals, dial taps), CONFIRM on start/pause/resume, LONG_PRESS on stop, REJECT on a bound. Arcs settle with a critically damped spring (snap under reduced motion, static outline in ambient).

## El hilo del día (Front W2)

- **Three pages** in one `HorizontalPager` (`beyondViewportPageCount = 0`, `key = { it }`): 0 Cronógrafo vivo (deck), 1 Pomodoro horológico, 2 El Hilo del día (24 h). The thread only ticks while it is the settled page; each page reads time through `LocalNowState`, never from the root.
- **Detail**: the closed sixty-tick ring holds the clock. «Empecé hace…» turns the bezel into ±1 / ±5 min steps bounded to `[-min(elapsed, 1440), +1440]` min (`TimeMath.stepAdjust`), one REJECT at a bound; the label reads «Tiempo trabajado» for clocks that had pauses. Confirmar commits, Cancelar when the delta is 0. Mineral Sage «Marca este momento» queues a bookmark.
- **Classify track**: from the detail, swipe up or turn the bezel past the clock into Proyecto → Etiquetas → Título → Nota (`ClassifyDoor`). Each door shows the current value; a scope the server never described reads as unconfirmed, never guessed. «Abrir» opens the radial selector in assign mode (Asignar / Quitar, preview «Sin proyecto → Diseño») or the text screen.
- **Text**: system dictation (`RecognizerIntent`) or keyboard (`RemoteInput`), then a review screen with the destination, a count or «Sobran N», Guardar / Dictar / Escribir / Descartar. The destination is fixed when the screen opens. Unsent or refused texts stay as local drafts (Más → Borradores). Transcribed text is never logged and `toString` hides it.
- **Radial selector**: favorites, projects or tags around the rim in a window of six (`Selector.slide`); the index nearest the selection widens into a double index. The bezel moves it, a tap on the rim only selects, the EdgeButton acts (Iniciar / Ver reloj / Asignar / Quitar). Large type falls back to list pickers.
- **Goals**: a dual ring — outer 4 dp for the selected goal, inner 2 dp for its combined goal — with a top gap for the clock, capped at 100 % (excess in text). «Combinar» links one project goal with one tag goal; ▶ Iniciar starts one clock with both filters, «Ver reloj» when exactly that clock already runs. Task goals are view-only. Recomputed on minute buckets.
- **Tile**: lateral index arcs (accent running, ochre paused, outline idle). Idle shows a «★ favorite» box and an «Iniciar» EdgeButton that starts a free clock (`start_free`).
- **Ongoing Activity** opens the deck focused on the primary running clock. **Ambient** shows only the time, focused h:mm and the count: no names, no Pomodoro label, low-bit safe.
- **Edits** (assign, title, note) are sent only when the receiver advertises `wear_caps` bit 0; offline replay of the original `client_ts_ms` needs bit 1. Older receivers keep the edits queued, never dropped. A refused title or note comes back as a draft with a banner.
- **Painters** (`SelectorPainter`, `GoalRingPainter`, `WatchDial`) prepare every `Paint`, `RectF` and buffer up front; `draw` allocates nothing (checked by source-scanning tests).
