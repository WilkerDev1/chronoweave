package dev.chronoweave.wear.data

import androidx.compose.runtime.Immutable

/**
 * «Empecé hace…»: the 5 s after a real local start during which the bezel rewinds the new clock's start.
 * Pure (no Android, no clocks): callers pass `SystemClock.elapsedRealtime()` as the monotonic time.
 *
 * The window follows the timer's identity, not its id: once the START syncs, the watch-local `local-<ref>` id is
 * replaced by the server UUID, and [clientRef] (the START's client action id) still finds the same row.
 */
@Immutable
data class StartGrace(
    val timerId: String,
    val clientRef: String?,
    val expiresElapsedRealtimeMs: Long,
) {
    fun isActive(nowMonotonicMs: Long): Boolean = nowMonotonicMs < expiresElapsedRealtimeMs

    fun remainingMs(nowMonotonicMs: Long): Long = (expiresElapsedRealtimeMs - nowMonotonicMs).coerceAtLeast(0L)

    fun matches(timer: WearTimer): Boolean =
        timer.id == timerId || (clientRef != null && timer.clientRef == clientRef)

    /** The newly started timer, under its current id (local or server). */
    fun resolve(timers: List<WearTimer>): WearTimer? = timers.firstOrNull { matches(it) }

    /**
     * Whether the hint and the bezel interception are still live: inside the window, the clock still exists and is
     * RUNNING. Pausing or stopping it cancels the window for good.
     */
    fun isLive(timers: List<WearTimer>, nowMonotonicMs: Long): Boolean =
        isActive(nowMonotonicMs) && resolve(timers)?.isRunning == true

    companion object {
        const val WINDOW_MS = 5_000L
        const val STEP_MS = 60_000L

        /**
         * A grace window only for a mutation that really created a clock locally (a queued START that added a timer).
         * Failures (null), an already-running favorite (focus only, no action) and resumes (RESUME) yield null.
         */
        fun fromMutation(m: TimerMutation?, nowMonotonicMs: Long): StartGrace? {
            val action = m?.action ?: return null
            if (action.type != WearActionType.START) return null
            val timer = m.timers.firstOrNull { it.id == action.timerId } ?: return null
            return StartGrace(timer.id, timer.clientRef ?: action.clientActionId, nowMonotonicMs + WINDOW_MS)
        }

        /**
         * Kotlin `adjust` delta for [steps] bezel detents (negative = counter-clockwise = "I started earlier").
         * - backwards: `+60 s` per detent (start moves 1 min earlier; `adjust_delta_secs: +60` on the wire);
         * - forwards: `-60 s` per detent, only as far as whole minutes already counted — the start never moves into
         *   the future. Null when nothing can change (the caller rejects with a haptic).
         */
        fun deltaForSteps(steps: Int, currentElapsedMs: Long): Long? = when {
            steps < 0 -> -steps * STEP_MS
            steps > 0 -> {
                val allowed = minOf(steps.toLong(), currentElapsedMs.coerceAtLeast(0L) / STEP_MS)
                if (allowed <= 0L) null else -allowed * STEP_MS
            }
            else -> null
        }

        /** «Desde HH:MM»: now minus the adjusted elapsed of the freshly started clock. */
        fun sinceEpochMs(timer: WearTimer, nowEpochMs: Long): Long = timer.effectiveStartEpochMs(nowEpochMs)
    }
}
