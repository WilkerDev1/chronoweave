package dev.chronoweave.wear.services

import android.app.NotificationManager
import androidx.core.app.NotificationCompat
import dev.chronoweave.wear.data.PomodoroEngine
import dev.chronoweave.wear.data.PomodoroPhase
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.data.WearTimer

/**
 * Pure (Android-free at runtime) decisions behind the Ongoing Activity, so they can be unit-tested:
 * which channel it posts to, when the foreground service must exist, and what the status shows.
 *
 * One UI Watch (Galaxy Watch, Wear OS 5/6) pins an app's Ongoing Activity as the round bubble at the bottom of the
 * watch face when the notification is ongoing, public on the lock screen and carries an Ongoing Activity with a
 * static + animated icon.
 */
object OngoingPolicy {
    /**
     * Channel importance is cached per id by the system, so raising LOW (v1, `chronoweave_ongoing`) to DEFAULT needs
     * a new id. Sound and vibration are disabled on the channel and every post is silent / alert-once.
     */
    const val CHANNEL_ID = "chronoweave_ongoing_v2"
    const val LEGACY_CHANNEL_ID = "chronoweave_ongoing"
    const val CHANNEL_IMPORTANCE = NotificationManager.IMPORTANCE_DEFAULT
    const val VISIBILITY = NotificationCompat.VISIBILITY_PUBLIC
    const val PRIORITY = NotificationCompat.PRIORITY_DEFAULT

    enum class Mode { NONE, STOPWATCH, POMODORO_FOCUS }

    /** A Pomodoro focus block is counting down (not paused, time left). */
    fun pomodoroFocusCounting(state: WearState, now: Long): Boolean {
        val p = state.pomodoro ?: return false
        if (p.phase != PomodoroPhase.FOCUS) return false
        if (PomodoroEngine.isPaused(p, state.activeTimers)) return false
        return PomodoroEngine.remainingMs(p, state.activeTimers, now) > 0L
    }

    /** The foreground service exists only while this is true: zero work (and zero battery) when idle. */
    fun shouldRun(state: WearState, now: Long): Boolean = mode(state, now) != Mode.NONE

    fun mode(state: WearState, now: Long): Mode = when {
        pomodoroFocusCounting(state, now) -> Mode.POMODORO_FOCUS
        state.hasRunning -> Mode.STOPWATCH
        else -> Mode.NONE
    }

    /** Selected timer if it runs, else the oldest running one. */
    fun primaryRunning(state: WearState): WearTimer? =
        state.focusedTimer?.takeIf { it.isRunning } ?: state.runningTimers.minByOrNull { it.startedAtEpochMs }

    /**
     * Changes that require re-publishing the Ongoing status (not the ticking itself — the system renders the
     * stopwatch / countdown). Pomodoro due instants are rounded to the second.
     */
    fun signature(state: WearState): Int = listOf(
        state.runningTimers.map { Triple(it.id, it.accumulatedMs, it.runningSinceEpochMs) },
        primaryRunning(state)?.id,
        state.privacyMode,
        state.runningTimers.map { it.title },
        state.pomodoro?.let { listOf(it.phase, it.entryId, it.paused, it.cycleIndex, it.dueAtEpochMs?.div(1000L), it.focusMs) },
    ).hashCode()
}
