package dev.chronoweave.wear.data

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/** A timer is either ticking or holding its accumulated time. Stopped timers leave the watch. */
@Serializable
enum class TimerState { RUNNING, PAUSED }

/**
 * One active clock on the watch. Several may coexist (any mix of RUNNING and PAUSED).
 *
 * Elapsed time is always derived, never ticked:
 * `RUNNING -> accumulatedMs + (now - runningSinceEpochMs)`, `PAUSED -> accumulatedMs`.
 */
@Serializable
data class WearTimer(
    val id: String,
    val title: String,
    val colorHex: String,
    val state: TimerState,
    val accumulatedMs: Long,
    val runningSinceEpochMs: Long,
    val focusTargetMs: Long? = null,
    val quickActivityId: String? = null,
    /** Wall-clock time the entry was first started; keeps deck order stable ("stable start order"). */
    val startedAtEpochMs: Long = runningSinceEpochMs,
    /** clientActionId of the START that created this timer locally (lets the server map local ids). */
    val clientRef: String? = null,
) {
    val isRunning: Boolean get() = state == TimerState.RUNNING

    fun currentElapsedMs(nowEpochMs: Long): Long =
        if (state == TimerState.RUNNING) {
            accumulatedMs + (nowEpochMs - runningSinceEpochMs).coerceAtLeast(0L)
        } else {
            accumulatedMs
        }

    /** The virtual wall-clock instant at which a never-paused clock would read the current elapsed. */
    fun effectiveStartEpochMs(nowEpochMs: Long): Long = nowEpochMs - currentElapsedMs(nowEpochMs)
}

/** A pinned favorite that starts with one tap. */
@Serializable
data class WearQuickActivity(
    val id: String,
    val title: String,
    val colorHex: String,
)

/** Goal period as sent in `goals_summary[].period` (`day` | `week` | `month` | `custom`). */
@Serializable
enum class GoalPeriod { DAY, WEEK, MONTH, CUSTOM }

@Serializable
enum class Pacing { MET, AHEAD, ON_TRACK, BEHIND }

/** A temporal goal ("Objetivo temporal") summarised for the wrist. */
@Serializable
data class WearGoalSummary(
    val id: String,
    val title: String,
    val period: GoalPeriod,
    /** Elapsed time credited to this goal at [snapshotAtEpochMs]. */
    val elapsedMs: Long,
    val targetMs: Long,
    val colorHex: String? = null,
    /** Quick activities whose running clocks also count towards this goal. */
    val activityIds: List<String> = emptyList(),
    val snapshotAtEpochMs: Long = 0L,
    /** Optional server-computed pacing; when absent the watch computes it locally. */
    val pacing: Pacing? = null,
    /**
     * False when the server did not send a recognisable period (older servers, or a value this build does not know):
     * [period] is then only a DAY fallback for local pacing, and the UI shows no period badge rather than a wrong "Hoy".
     */
    val periodKnown: Boolean = true,
)

@Serializable
enum class WearActionType(val wire: String) {
    @SerialName("start") START("start"),
    @SerialName("pause") PAUSE("pause"),
    @SerialName("resume") RESUME("resume"),
    @SerialName("stop") STOP("stop"),
    @SerialName("adjust") ADJUST("adjust"),
}

/** A user action applied optimistically and waiting to reach the phone or the server. */
@Serializable
data class PendingWearAction(
    val clientActionId: String,
    val type: WearActionType,
    val timerId: String? = null,
    val quickActivityId: String? = null,
    val adjustDeltaSecs: Long? = null,
    val focusTargetMs: Long? = null,
    val clientTsMs: Long,
    /** Copied on START so the action can be replayed even if the favorite disappears from the snapshot. */
    val title: String? = null,
    val colorHex: String? = null,
    val attempts: Int = 0,
    /** When the action was last handed to the phone; the phone acks via `acked_action_ids`. */
    val sentAtMs: Long? = null,
    /**
     * The phone acked it while serving a `stale` snapshot: the phone's durable queue now owns delivery,
     * so it is never re-sent over Bluetooth, but it is still replayed optimistically until a fresh
     * snapshot shows the phone queue drained.
     */
    val phoneAcked: Boolean = false,
)

@Serializable
enum class SyncChannel { NONE, PHONE, DIRECT }

/** Everything the watch persists. Kept deliberately small: it is rewritten on every action. */
data class WearState(
    val serverUrl: String,
    val accessToken: String? = null,
    val refreshToken: String? = null,
    val activeTimers: List<WearTimer> = emptyList(),
    val quickActivities: List<WearQuickActivity> = emptyList(),
    val goals: List<WearGoalSummary> = emptyList(),
    val pendingActions: List<PendingWearAction> = emptyList(),
    val lastSyncEpochMs: Long = 0L,
    val selectedTimerId: String? = null,
    val todayTotalMs: Long = 0L,
    val todayTotalAtEpochMs: Long = 0L,
    val dailyGoalMs: Long? = null,
    val privacyMode: Boolean = false,
    val lastSyncChannel: SyncChannel = SyncChannel.NONE,
    val lastSyncError: String? = null,
) {
    val isPaired: Boolean get() = !accessToken.isNullOrBlank()

    /**
     * State after Unpair: drops the tokens AND every account-scoped datum (timers, favorites, goals, totals and,
     * above all, queued offline actions, which would otherwise be delivered to the next account paired). Only
     * device settings survive.
     */
    fun signedOut(): WearState = WearState(serverUrl = serverUrl, privacyMode = privacyMode)
    val runningTimers: List<WearTimer> get() = activeTimers.filter { it.isRunning }
    val pausedTimers: List<WearTimer> get() = activeTimers.filter { !it.isRunning }
    val hasRunning: Boolean get() = activeTimers.any { it.isRunning }

    /**
     * Glance surfaces (Tile, Ongoing, complications) focus one timer: the last explicitly selected
     * active timer, else the oldest running one, else the oldest paused one.
     */
    val focusedTimer: WearTimer?
        get() = activeTimers.firstOrNull { it.id == selectedTimerId }
            ?: runningTimers.minByOrNull { it.startedAtEpochMs }
            ?: activeTimers.minByOrNull { it.startedAtEpochMs }

    fun timer(id: String?): WearTimer? = activeTimers.firstOrNull { it.id == id }

    /** Today's total including the live part of running clocks since the last server total. */
    fun todayTotalNow(nowEpochMs: Long): Long {
        val since = todayTotalAtEpochMs
        val live = runningTimers.sumOf { t -> (nowEpochMs - maxOf(t.runningSinceEpochMs, since)).coerceAtLeast(0L) }
        return todayTotalMs + live
    }
}
