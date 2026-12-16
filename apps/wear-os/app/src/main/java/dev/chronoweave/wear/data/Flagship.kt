package dev.chronoweave.wear.data

import androidx.compose.runtime.Immutable
import java.util.concurrent.ConcurrentHashMap

/**
 * Emoji marks for activities. The server stores a free `icon` string (an emoji from the web picker, but older data
 * may hold Material icon names such as `"target"`). Only short, pure-emoji strings are drawn; anything else falls
 * back to the activity's color dot so the watch never prints a raw word in a 20dp glyph slot.
 */
object EmojiIcon {
    private const val MAX_CHARS = 16 // a ZWJ family / flag sequence fits; sentences do not
    private const val MAX_CACHE_ENTRIES = 64
    private const val NULL_SENTINEL = "\u0000"
    private val cache = ConcurrentHashMap<String, String>()

    fun displayable(raw: String?): String? {
        if (raw.isNullOrEmpty()) return null
        cache[raw]?.let { return if (it === NULL_SENTINEL) null else it }
        val resolved = computeDisplayable(raw)
        if (cache.size < MAX_CACHE_ENTRIES) {
            cache[raw] = resolved ?: NULL_SENTINEL
        }
        return resolved
    }

    private fun computeDisplayable(raw: String): String? {
        val s = raw.trim()
        if (s.isEmpty() || s.length > MAX_CHARS) return null
        var hasPictograph = false
        var graphemeStarts = 0
        var i = 0
        var joinNext = false
        while (i < s.length) {
            val cp = s.codePointAt(i)
            i += Character.charCount(cp)
            when {
                cp == 0x200D -> { joinNext = true; continue } // ZWJ glues the next pictograph
                cp == 0xFE0F || cp == 0xFE0E -> continue // variation selectors
                cp in 0x1F3FB..0x1F3FF -> continue // skin tone modifiers
                cp in 0xE0020..0xE007F -> continue // tag sequences (subdivision flags)
                cp == 0x20E3 -> { hasPictograph = true; continue } // keycap
                cp in 0x1F1E6..0x1F1FF -> { // regional indicators: a pair is one flag
                    hasPictograph = true
                    if (!joinNext) graphemeStarts++
                    // consume the partner indicator, if any
                    if (i < s.length && s.codePointAt(i) in 0x1F1E6..0x1F1FF) i += 2
                }
                isPictograph(cp) -> {
                    hasPictograph = true
                    if (!joinNext) graphemeStarts++
                }
                // Digits, '#' and '*' only as keycap bases (followed by U+20E3).
                (cp in '0'.code..'9'.code || cp == '#'.code || cp == '*'.code) && s.indexOf('⃣', i) >= 0 -> {
                    if (!joinNext) graphemeStarts++
                }
                else -> return null // letters, punctuation, whitespace: not an emoji mark
            }
            joinNext = false
        }
        return if (hasPictograph && graphemeStarts in 1..2) s else null
    }

    private fun isPictograph(cp: Int): Boolean =
        cp in 0x1F300..0x1FAFF || // symbols & pictographs, emoticons, transport, supplemental, extended-A
            cp in 0x2600..0x27BF || // misc symbols, dingbats
            cp in 0x2B00..0x2BFF || // arrows / stars (⭐ ⬛)
            cp in 0x2190..0x21FF || // arrows (↩ ↪)
            cp in 0x2300..0x23FF || // technical (⌚ ⏰ ⏳)
            cp in 0x1F000..0x1F2FF || // mahjong, cards, enclosed alphanumerics (🅰 🆗)
            cp == 0x00A9 || cp == 0x00AE || cp == 0x203C || cp == 0x2049 || cp == 0x2122 || cp == 0x2139 ||
            cp == 0x3030 || cp == 0x303D || cp == 0x3297 || cp == 0x3299
}

/**
 * Synced OLED accent (`accent_dark_hex`). The watch only accepts a color that stays legible and on-brand on pure
 * black: `#RRGGBB`, contrast ≥ 5:1 against #000000, and never violet / purple / magenta (DESIGN_WEAR guardrail).
 * Everything else resolves to Copper Ember.
 */
object OledAccent {
    const val COPPER_EMBER = 0xFFFFAF91.toInt()
    const val MIN_CONTRAST = 5.0
    private val HEX = Regex("^#?[0-9A-Fa-f]{6}$")

    fun resolve(hex: String?): Int = parse(hex)?.takeIf(::isSafe) ?: COPPER_EMBER

    fun parse(hex: String?): Int? {
        val h = hex?.trim() ?: return null
        if (!HEX.matches(h)) return null
        return (0xFF000000 or h.removePrefix("#").toLong(16)).toInt()
    }

    fun isSafe(argb: Int): Boolean = contrastOnBlack(argb) >= MIN_CONTRAST && !isViolet(argb)

    /** WCAG contrast ratio against #000000: (L + 0.05) / 0.05. */
    fun contrastOnBlack(argb: Int): Double = (luminance(argb) + 0.05) / 0.05

    fun luminance(argb: Int): Double {
        fun ch(v: Int): Double {
            val c = v / 255.0
            return if (c <= 0.03928) c / 12.92 else Math.pow((c + 0.055) / 1.055, 2.4)
        }
        return 0.2126 * ch((argb shr 16) and 0xFF) + 0.7152 * ch((argb shr 8) and 0xFF) + 0.0722 * ch(argb and 0xFF)
    }

    /** Hue in 255°–335° with visible saturation: violet, purple, magenta (forbidden on the watch). */
    fun isViolet(argb: Int): Boolean {
        val r = ((argb shr 16) and 0xFF) / 255f
        val g = ((argb shr 8) and 0xFF) / 255f
        val b = (argb and 0xFF) / 255f
        val max = maxOf(r, g, b)
        val min = minOf(r, g, b)
        val delta = max - min
        if (max == 0f || delta / max < 0.2f) return false // near-grey: no hue to speak of
        val hue = when (max) {
            r -> 60f * (((g - b) / delta) % 6f)
            g -> 60f * (((b - r) / delta) + 2f)
            else -> 60f * (((r - g) / delta) + 4f)
        }.let { if (it < 0f) it + 360f else it }
        return hue in 255f..335f
    }
}

/** A Pomodoro preset selectable with the bezel: focus minutes + its breaks (long break every set). */
@Immutable
data class PomodoroPreset(val focusMin: Int, val shortMin: Int, val longMin: Int = 20) {
    val focusMs: Long get() = focusMin * 60_000L
    val shortMs: Long get() = shortMin * 60_000L
    val longMs: Long get() = longMin * 60_000L
}

/** What completed when [PomodoroEngine.evaluate] advanced the session (drives the distinct haptic pulse). */
enum class PomodoroEvent { FOCUS_DONE, FOCUS_CANCELLED, BREAK_DONE }

/** Visual role of the progress ring: Copper (accent) focus, Sage break, Ochre paused. */
enum class PomodoroTone { FOCUS, BREAK, PAUSED, IDLE }

/**
 * Pure Pomodoro state machine shared by the server mirror and the device-only fallback. Mirrors the Rust
 * `PomodoroSession` semantics: focus completion advances the cycle once (wrapping to 1) and leaves "break ready";
 * the break after the set's last block is long; an early stop cancels the block without counting it.
 */
object PomodoroEngine {
    val PRESETS = listOf(PomodoroPreset(25, 5), PomodoroPreset(45, 15), PomodoroPreset(50, 10))
    const val DEFAULT_CYCLES = 4

    fun linkedTimer(p: WearPomodoro, timers: List<WearTimer>): WearTimer? =
        p.entryId?.let { id -> timers.firstOrNull { it.id == id } }

    /** Milliseconds left in the current phase, derived from real segments / due time. Never negative. */
    fun remainingMs(p: WearPomodoro, timers: List<WearTimer>, now: Long): Long = when (p.phase) {
        PomodoroPhase.FOCUS -> {
            val t = linkedTimer(p, timers)
            when {
                t != null -> p.focusMs - (t.currentElapsedMs(now) - p.baseElapsedMs)
                p.dueAtEpochMs != null && !p.paused -> p.dueAtEpochMs - now
                else -> p.remainingMs
            }
        }
        PomodoroPhase.SHORT_BREAK, PomodoroPhase.LONG_BREAK -> p.dueAtEpochMs?.let { it - now } ?: p.remainingMs
        PomodoroPhase.IDLE -> if (p.isBreakReady) 0L else p.focusMs
    }.coerceAtLeast(0L)

    /** Length of the current phase (ring full scale). */
    fun phaseLengthMs(p: WearPomodoro): Long = when (p.phase) {
        PomodoroPhase.FOCUS, PomodoroPhase.IDLE -> p.focusMs
        PomodoroPhase.SHORT_BREAK -> p.shortMs
        PomodoroPhase.LONG_BREAK -> p.longMs
    }.coerceAtLeast(1L)

    /** Ring fill 0..1: elapsed share of the phase (full when break is ready). */
    fun progress(p: WearPomodoro, timers: List<WearTimer>, now: Long): Float {
        if (p.isBreakReady) return 1f
        if (p.phase == PomodoroPhase.IDLE) return 0f
        val len = phaseLengthMs(p)
        return (1f - remainingMs(p, timers, now).toFloat() / len).coerceIn(0f, 1f)
    }

    fun isPaused(p: WearPomodoro, timers: List<WearTimer>): Boolean =
        p.phase == PomodoroPhase.FOCUS && (linkedTimer(p, timers)?.let { !it.isRunning } ?: p.paused)

    fun tone(p: WearPomodoro?, timers: List<WearTimer>): PomodoroTone = when {
        p == null -> PomodoroTone.IDLE
        isPaused(p, timers) -> PomodoroTone.PAUSED
        p.phase == PomodoroPhase.FOCUS -> PomodoroTone.FOCUS
        p.phase.isBreak || p.isBreakReady -> PomodoroTone.BREAK
        else -> PomodoroTone.IDLE
    }

    /** Block to show as "n/N": during focus the running one; on a break or break-ready the one just finished. */
    fun displayBlock(p: WearPomodoro): Int {
        val n = p.cyclesPerLongBreak.coerceAtLeast(1)
        val idx = if (p.phase.isBreak || p.isBreakReady) p.cycleIndex - 1 else p.cycleIndex
        return ((idx - 1) % n + n) % n + 1
    }

    /** The break offered after the block that just completed (server: long when the set wrapped to 1). */
    fun breakPhase(p: WearPomodoro): PomodoroPhase =
        if (p.cycleIndex <= 1) PomodoroPhase.LONG_BREAK else PomodoroPhase.SHORT_BREAK

    /** Minutes of the break the "Descansar n min" action offers (long after the set's last block). */
    fun nextBreakMinutes(p: WearPomodoro?, fallback: PomodoroPreset): Int {
        val ms = p?.let { if (breakPhase(it) == PomodoroPhase.LONG_BREAK) it.longMs else it.shortMs } ?: fallback.shortMs
        return (ms / 60_000L).toInt()
    }

    /** Local focus block linked to an already-started normal timer [timerId]. */
    fun startLocal(
        previous: WearPomodoro?,
        preset: PomodoroPreset,
        timerId: String,
        activityId: String?,
        now: Long,
        baseElapsedMs: Long = 0L,
    ): WearPomodoro {
        val cycles = previous?.cyclesPerLongBreak ?: DEFAULT_CYCLES
        return WearPomodoro(
            phase = PomodoroPhase.FOCUS,
            cycleIndex = previous?.cycleIndex?.coerceIn(1, cycles) ?: 1,
            cyclesPerLongBreak = cycles,
            focusMs = preset.focusMs,
            shortMs = preset.shortMs,
            longMs = preset.longMs,
            entryId = timerId,
            blockId = "local-$now",
            dueAtEpochMs = now + preset.focusMs,
            paused = false,
            remainingMs = preset.focusMs,
            local = true,
            activityId = activityId,
            baseElapsedMs = baseElapsedMs,
        )
    }

    fun startBreak(p: WearPomodoro, now: Long): WearPomodoro {
        if (p.phase.isBreak || !p.isBreakReady) return p
        val phase = breakPhase(p)
        val len = if (phase == PomodoroPhase.LONG_BREAK) p.longMs else p.shortMs
        return p.copy(phase = phase, entryId = null, paused = false, remainingMs = len, dueAtEpochMs = now + len)
    }

    /** Skip the pending or running break: ready for the next focus (cycle untouched). */
    fun skip(p: WearPomodoro): WearPomodoro = when {
        p.phase.isBreak || p.isBreakReady -> settleIdle(p)
        else -> p
    }

    private fun settleIdle(p: WearPomodoro) =
        p.copy(phase = PomodoroPhase.IDLE, entryId = null, dueAtEpochMs = null, paused = false, remainingMs = p.focusMs, baseElapsedMs = 0L)

    /** Back to block 1, ready for focus (mirrors `POST /pomodoro/reset`: logged blocks are kept). */
    fun reset(p: WearPomodoro): WearPomodoro = settleIdle(p).copy(cycleIndex = 1)

    /** Early stop of the focus block: back to ready, the block is not counted. */
    fun cancelFocus(p: WearPomodoro): WearPomodoro = if (p.phase == PomodoroPhase.FOCUS) settleIdle(p) else p

    private fun completeFocus(p: WearPomodoro) = p.copy(
        phase = PomodoroPhase.IDLE,
        cycleIndex = if (p.cycleIndex >= p.cyclesPerLongBreak) 1 else p.cycleIndex + 1,
        entryId = null,
        dueAtEpochMs = null,
        paused = false,
        remainingMs = 0L,
        baseElapsedMs = 0L,
    )

    /** Result of [evaluate]: the next session, what completed, and (focus done) how long the block overran. */
    data class Step(val pomodoro: WearPomodoro?, val event: PomodoroEvent? = null, val stopTimerId: String? = null, val overrunMs: Long = 0L)

    /**
     * Advances the session against the timers at [now] (called on app open, on the visible tick reaching zero
     * and by the one-shot completion alarm — never on a polling loop).
     * Focus done: the linked timer must be stopped ([Step.stopTimerId]) and trimmed by [Step.overrunMs] so the log
     * shows exactly the focus length, like the server's stop-at-`due_at`.
     */
    fun evaluate(p: WearPomodoro?, timers: List<WearTimer>, now: Long): Step {
        p ?: return Step(null)
        return when (p.phase) {
            PomodoroPhase.FOCUS -> {
                val t = linkedTimer(p, timers)
                when {
                    t != null -> {
                        val elapsed = t.currentElapsedMs(now) - p.baseElapsedMs
                        if (elapsed >= p.focusMs) Step(completeFocus(p), PomodoroEvent.FOCUS_DONE, t.id, elapsed - p.focusMs)
                        else Step(p.copy(paused = !t.isRunning, remainingMs = p.focusMs - elapsed, dueAtEpochMs = if (t.isRunning) now + p.focusMs - elapsed else null))
                    }
                    // Linked timer vanished (stopped elsewhere): a local block is cancelled, uncounted. A server block
                    // waits for the next GET (the server decides between completion and cancellation).
                    p.local -> Step(settleIdle(p), PomodoroEvent.FOCUS_CANCELLED)
                    p.dueAtEpochMs != null && !p.paused && now >= p.dueAtEpochMs -> Step(completeFocus(p), PomodoroEvent.FOCUS_DONE)
                    else -> Step(p)
                }
            }
            PomodoroPhase.SHORT_BREAK, PomodoroPhase.LONG_BREAK ->
                if (p.dueAtEpochMs != null && now >= p.dueAtEpochMs) Step(settleIdle(p), PomodoroEvent.BREAK_DONE) else Step(p)
            PomodoroPhase.IDLE -> Step(p)
        }
    }

    /** Local instant the current phase completes (one-shot alarm target), or null when nothing is counting down. */
    fun dueAt(p: WearPomodoro?, timers: List<WearTimer>, now: Long): Long? {
        p ?: return null
        return when (p.phase) {
            PomodoroPhase.FOCUS -> {
                val t = linkedTimer(p, timers)
                when {
                    t != null -> if (t.isRunning) now + (p.focusMs - (t.currentElapsedMs(now) - p.baseElapsedMs)).coerceAtLeast(0L) else null
                    p.paused -> null
                    else -> p.dueAtEpochMs
                }
            }
            PomodoroPhase.SHORT_BREAK, PomodoroPhase.LONG_BREAK -> p.dueAtEpochMs
            PomodoroPhase.IDLE -> null
        }
    }
}

/** 1-tap Express Start on the deck: the first pinned favorite that is not already active (null hides the pill). */
object ExpressStart {
    fun target(state: WearState): WearQuickActivity? {
        val active = state.activeTimers.mapNotNull { it.quickActivityId }.toSet()
        return state.quickActivities.firstOrNull { it.id !in active }
    }

    /** Favorite a Pomodoro block is logged to: the session's own, then the focused timer's, then the first. */
    fun pomodoroActivity(state: WearState): WearQuickActivity? {
        val ids = listOfNotNull(state.pomodoro?.activityId, state.focusedTimer?.quickActivityId)
        return ids.firstNotNullOfOrNull { id -> state.quickActivities.firstOrNull { it.id == id } } ?: state.quickActivities.firstOrNull()
    }
}
