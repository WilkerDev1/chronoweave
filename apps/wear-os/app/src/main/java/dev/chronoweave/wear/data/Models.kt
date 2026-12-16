package dev.chronoweave.wear.data

import androidx.compose.runtime.Immutable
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
@Immutable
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
    /** Optional emoji of the activity (see [dev.chronoweave.wear.data.EmojiIcon]); null shows the color dot. */
    val icon: String? = null,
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
@Immutable
@Serializable
data class WearQuickActivity(
    val id: String,
    val title: String,
    val colorHex: String,
    /** Optional emoji; non-emoji values (e.g. Material icon names) fall back to the color dot. */
    val icon: String? = null,
)

/** A synced project: "Por proyecto" starts an entry linked to it (no favorite needed). */
@Immutable
@Serializable
data class WearProject(
    val id: String,
    val name: String,
    val colorHex: String,
    /** Optional emoji; non-emoji values fall back to the color dot. */
    val icon: String? = null,
)

/** A synced tag: "Por etiqueta" starts an entry tagged with it, titled `#name`. */
@Immutable
@Serializable
data class WearTag(
    val id: String,
    val name: String,
    val colorHex: String,
    val icon: String? = null,
) {
    /** Timer title of an entry started from this tag. */
    val timerTitle: String get() = "#$name"
}

/** Goal period as sent in `goals_summary[].period` (`day` | `week` | `month` | `custom`). */
@Serializable
enum class GoalPeriod { DAY, WEEK, MONTH, CUSTOM }

@Serializable
enum class Pacing { MET, AHEAD, ON_TRACK, BEHIND }

/** A temporal goal ("Objetivo temporal") summarised for the wrist. */
@Immutable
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
    /**
     * «Marca este momento»: a timestamped bookmark on a running entry. Never mutates the clock; the server appends
     * `- 🔖 Marca a las HH:MM (+Xm)` to the entry notes. Never coalesced, and adjusts never merge across it.
     */
    @SerialName("bookmark") BOOKMARK("bookmark"),
}

/** A user action applied optimistically and waiting to reach the phone or the server. */
@Immutable
@Serializable
data class PendingWearAction(
    val clientActionId: String,
    val type: WearActionType,
    val timerId: String? = null,
    val quickActivityId: String? = null,
    /** START target: a project (Por proyecto). All three targets null = unfiltered free timer. */
    val projectId: String? = null,
    /** START target: a tag (Por etiqueta). */
    val tagId: String? = null,
    val adjustDeltaSecs: Long? = null,
    val focusTargetMs: Long? = null,
    val clientTsMs: Long,
    /** Copied on START so the action can be replayed even if the favorite disappears from the snapshot. */
    val title: String? = null,
    val colorHex: String? = null,
    /** Copied on START with the title, so a replayed project / tag start keeps its emoji. */
    val icon: String? = null,
    val attempts: Int = 0,
    /** When the action was last handed to the phone; the phone acks via `acked_action_ids`. */
    val sentAtMs: Long? = null,
    /**
     * The phone acked it while serving a `stale` snapshot: the phone's durable queue now owns delivery,
     * so it is never re-sent over Bluetooth, but it is still replayed optimistically until a fresh
     * snapshot shows the phone queue drained.
     */
    val phoneAcked: Boolean = false,
    /** Bluetooth hand-offs to the phone (unlike [attempts], not bumped by direct-HTTP failures). */
    val phoneSends: Int = 0,
)

@Serializable
enum class SyncChannel { NONE, PHONE, DIRECT }

/** Server `PomodoroPhase` (`idle | focus | short_break | long_break`). Breaks are never logged as time. */
@Serializable
enum class PomodoroPhase(val wire: String) {
    IDLE("idle"), FOCUS("focus"), SHORT_BREAK("short_break"), LONG_BREAK("long_break");

    val isBreak: Boolean get() = this == SHORT_BREAK || this == LONG_BREAK

    companion object {
        fun parse(raw: String?): PomodoroPhase? = entries.firstOrNull { it.wire == raw?.trim()?.lowercase() }
    }
}

/**
 * Guided Pomodoro mirrored on the wrist. Times are on the LOCAL clock (server values are shifted by the skew).
 *
 * - FOCUS: the block is the normal timer [entryId]; remaining = `focusMs - elapsed(entry)`, recomputed from its
 *   segments (never a mutable countdown). [dueAtEpochMs] is only a hint for the one-shot completion alarm.
 * - IDLE with [remainingMs] == 0: break ready (the cycle already advanced). IDLE otherwise: ready for focus.
 * - SHORT/LONG_BREAK: runs until [dueAtEpochMs].
 * - [local]: device-only fallback for servers without `/api/v1/pomodoro` (404) or phone-only pairing.
 */
@Immutable
@Serializable
data class WearPomodoro(
    val phase: PomodoroPhase,
    /** 1-based index of the current (or next) focus block in the set, as on the server. */
    val cycleIndex: Int = 1,
    val cyclesPerLongBreak: Int = 4,
    val focusMs: Long,
    val shortMs: Long,
    val longMs: Long,
    val entryId: String? = null,
    val blockId: String? = null,
    val dueAtEpochMs: Long? = null,
    val paused: Boolean = false,
    val remainingMs: Long = focusMs,
    val local: Boolean = false,
    /** Quick activity the focus blocks are logged to (local mode needs it to start the next block). */
    val activityId: String? = null,
    /** Local mode only: the linked timer's elapsed when the block began (it may have been running already). */
    val baseElapsedMs: Long = 0L,
) {
    val isBreakReady: Boolean get() = phase == PomodoroPhase.IDLE && remainingMs <= 0L
    val isActive: Boolean get() = phase != PomodoroPhase.IDLE || isBreakReady
}

/** Everything the watch persists. Kept deliberately small: it is rewritten on every action. */
@Immutable
data class WearState(
    val serverUrl: String,
    val accessToken: String? = null,
    val refreshToken: String? = null,
    val activeTimers: List<WearTimer> = emptyList(),
    val quickActivities: List<WearQuickActivity> = emptyList(),
    /** Synced projects for "Por proyecto" (empty on older servers). */
    val projects: List<WearProject> = emptyList(),
    /** Synced tags for "Por etiqueta" (empty on older servers). */
    val tags: List<WearTag> = emptyList(),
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
    /** Guided Pomodoro session (server-mirrored or local fallback). */
    val pomodoro: WearPomodoro? = null,
    /** OLED accent synced from the web (`accent_dark_hex`); validated by [OledAccent] before use. */
    val accentDarkHex: String? = null,
    /** `/api/v1/pomodoro` support of the paired server: null unknown, true supported, false 404 (local fallback). */
    val pomodoroServer: Boolean? = null,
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
        get() {
            var oldestRunning: WearTimer? = null
            var oldestAny: WearTimer? = null
            for (i in activeTimers.indices) {
                val t = activeTimers[i]
                if (t.id == selectedTimerId) return t
                if (t.isRunning && (oldestRunning == null || t.startedAtEpochMs < oldestRunning.startedAtEpochMs)) {
                    oldestRunning = t
                }
                if (oldestAny == null || t.startedAtEpochMs < oldestAny.startedAtEpochMs) {
                    oldestAny = t
                }
            }
            return oldestRunning ?: oldestAny
        }

    fun timer(id: String?): WearTimer? {
        if (id == null) return null
        for (i in activeTimers.indices) {
            val t = activeTimers[i]
            if (t.id == id) return t
        }
        return null
    }

    /** Today's total including the live part of running clocks since the last server total. */
    fun todayTotalNow(nowEpochMs: Long): Long {
        val since = todayTotalAtEpochMs
        var live = 0L
        for (i in activeTimers.indices) {
            val t = activeTimers[i]
            if (t.isRunning) {
                val delta = nowEpochMs - maxOf(t.runningSinceEpochMs, since)
                if (delta > 0L) live += delta
            }
        }
        return todayTotalMs + live
    }
}
