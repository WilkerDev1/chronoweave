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
    /** Project of the entry. Only meaningful while [isScopeKnown]: null then means "no project". */
    val projectId: String? = null,
    /** Tags of the entry; null = the server never described this entry's scope (older server, favorite start). */
    val tagIds: List<String>? = null,
    /** Server revision of the entry: the base of `if_revision` for title and project edits. */
    val revision: Long? = null,
    /** Start of the current uninterrupted run, on the local clock (pairs the clock with its block in «El Hilo»). */
    val spanStartEpochMs: Long? = null,
) {
    val isRunning: Boolean get() = state == TimerState.RUNNING

    /** The clock was paused at some point: its duration no longer says when it began. */
    val hadPauses: Boolean get() = !isRunning || spanStartEpochMs != null && spanStartEpochMs - startedAtEpochMs >= 1_000L

    /** True when [projectId] / [tagIds] describe the entry completely (never inferred from names or colors). */
    val isScopeKnown: Boolean get() = tagIds != null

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

/** What a goal measures (`goals_summary[].scope`). Never inferred from a title or a color. */
@Serializable
enum class GoalScopeType(val wire: String) {
    ALL("all"), PROJECT("project"), TAG("tag"), TASK("task");

    companion object {
        fun parse(raw: String?): GoalScopeType? = entries.firstOrNull { it.wire == raw?.trim()?.lowercase() }
    }
}

@Immutable
@Serializable
data class WearGoalScope(val type: GoalScopeType, val id: String? = null)

/** A Project goal and a Tag goal read together on the wrist («Combinar»). Local to this watch. */
@Immutable
@Serializable
data class WearGoalLink(val projectGoalId: String, val tagGoalId: String) {
    fun contains(goalId: String): Boolean = goalId == projectGoalId || goalId == tagGoalId
    fun other(goalId: String): String? = when (goalId) {
        projectGoalId -> tagGoalId
        tagGoalId -> projectGoalId
        else -> null
    }
}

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
    /** Server filter of the goal; null on older servers (the last confirmed value is then shown without ticking). */
    val scope: WearGoalScope? = null,
    /** Exclusive end of the account's current period, on the local clock: nothing is credited past it. */
    val untilEpochMs: Long? = null,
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
    /** Classify an entry: exactly one of project, clear project, add tag, remove tag (`wear_caps` bit 0). */
    @SerialName("assign") ASSIGN("assign"),
    /** Replace the entry description with [PendingWearAction.text] (`wear_caps` bit 0). */
    @SerialName("title") TITLE("title"),
    /** Append [PendingWearAction.text] as one line of the entry notes (`wear_caps` bit 0). */
    @SerialName("note") NOTE("note");

    /** Actions an older server or phone bridge does not know; gated by [WearCaps.EDIT]. */
    val isEdit: Boolean get() = this == ASSIGN || this == TITLE || this == NOTE
}

/** `wear_caps` bits published by the server (and masked by the phone bridge). Absent = 0 = classic contract. */
object WearCaps {
    /** `assign`, `title` and `note` are understood end to end. */
    const val EDIT = 1
    /** `offline:true` replays keep their original `client_ts_ms` for up to 30 days. */
    const val OFFLINE_REPLAY = 2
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
    /** ASSIGN: leave the entry without a project. */
    val clearProject: Boolean = false,
    /** ASSIGN: one tag to add / to remove. */
    val addTagId: String? = null,
    val removeTagId: String? = null,
    /** TITLE / NOTE: the reviewed text. Private: never logged, never in a notification. */
    val text: String? = null,
    /** Revision the user saw when editing a server entry; moves on only with this watch's own confirmed acks. */
    val ifRevision: Long? = null,
    /**
     * Edits on an entry that was still local when edited keep addressing it by its START's client id, even after the
     * server id is known: they belong to that start and need no revision.
     */
    val entryRef: String? = null,
) {
    /** Never log the transcribed text. */
    override fun toString(): String =
        "PendingWearAction(id=$clientActionId, type=$type, timer=$timerId, ts=$clientTsMs, attempts=$attempts, phoneAcked=$phoneAcked, text=${if (text == null) "-" else "<redacted>"})"
}

@Serializable
enum class DraftKind { TITLE, NOTE }

/** Text the user dictated or typed and has not delivered: kept for its original entry until saved or discarded. */
@Immutable
@Serializable
data class WearDraft(
    val id: String,
    val kind: DraftKind,
    val timerId: String,
    /** Title of the destination when the draft was written (the entry may have left the watch since). */
    val timerTitle: String,
    val text: String,
    val entryRef: String? = null,
    val ifRevision: Long? = null,
    /** True when the server refused it: the user can correct it and save again. */
    val rejected: Boolean = false,
    val createdAtEpochMs: Long = 0L,
) {
    /** Never log the transcribed text. */
    override fun toString(): String = "WearDraft(id=$id, kind=$kind, timer=$timerId, rejected=$rejected, text=<redacted>)"
}

/** `hilo.p[i]`: a project or activity of the day (ARGB-free `#RRGGBB` and a short name). */
@Immutable
@Serializable
data class WearDayTint(val hex: String, val name: String)

/** `hilo.b[i]`: worked minutes `[startMin, startMin + durMin)` since the account's midnight. */
@Immutable
@Serializable
data class WearDayBlock(val startMin: Int, val durMin: Int, val tint: Int) {
    val endMin: Int get() = startMin + durMin
}

/** `hilo.m[i]`: a bookmark inside block [block]; two marks may share a minute. */
@Immutable
@Serializable
data class WearDayMark(val min: Int, val block: Int)

/** «El Hilo del día» as last received: one account-local day, never repainted as another one. */
@Immutable
@Serializable
data class WearDay(
    /** Account midnight on the server clock (the instant civil labels are computed from). */
    val dayStartMs: Long,
    val zone: String,
    /** Real minutes of the day: 1380 / 1440 / 1500 across DST changes. */
    val minutes: Int,
    val tints: List<WearDayTint> = emptyList(),
    val blocks: List<WearDayBlock> = emptyList(),
    val marks: List<WearDayMark> = emptyList(),
    /** History was trimmed to fit the packet: a gap then means "no data", not "nothing recorded". */
    val cut: Boolean = false,
    /** Server instant the picture is true for. */
    val asOfMs: Long = 0L,
    /** `localNow - serverNow` when it was received. */
    val skewMs: Long = 0L,
) {
    fun serverNow(localNowMs: Long): Long = localNowMs - skewMs
    fun isCurrent(localNowMs: Long): Boolean =
        serverNow(localNowMs) - dayStartMs in 0L until minutes * 60_000L
}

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
    /** `wear_caps` per transport: what the phone bridge / the server directly understand. */
    val capsPhone: Int = 0,
    val capsDirect: Int = 0,
    /** Last «Hilo del día» received (kept while the server omits it on the same day). */
    val hilo: WearDay? = null,
    /** Project + Tag goals read as two rings. */
    val goalLinks: List<WearGoalLink> = emptyList(),
    /** Unsaved or refused titles and notes. */
    val drafts: List<WearDraft> = emptyList(),
) {
    /** At least one transport can carry `assign` / `title` / `note`. */
    val canEditEntries: Boolean get() = (capsPhone or capsDirect) and WearCaps.EDIT != 0

    val isPaired: Boolean get() = !accessToken.isNullOrBlank()

    /**
     * State after Unpair: drops the tokens AND every account-scoped datum (timers, favorites, goals, totals and,
     * above all, queued offline actions, which would otherwise be delivered to the next account paired). Only
     * device settings survive.
     */
    fun signedOut(): WearState = WearState(serverUrl = serverUrl, privacyMode = privacyMode)

    fun project(id: String?): WearProject? = if (id == null) null else projects.firstOrNull { it.id == id }
    fun tag(id: String?): WearTag? = if (id == null) null else tags.firstOrNull { it.id == id }
    fun goal(id: String?): WearGoalSummary? = if (id == null) null else goals.firstOrNull { it.id == id }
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

    /** The same clock under its current id: the server renames a local one, its START's client id stays. */
    fun timer(id: String?, clientRef: String?): WearTimer? =
        timer(id) ?: clientRef?.let { ref -> activeTimers.firstOrNull { it.clientRef == ref } }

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

    /**
     * [todayTotalNow] for a known local midnight: a base confirmed on a previous day is never shown as today's, only
     * what the running clocks have added since [dayStartMs].
     */
    fun todayTotalSince(nowEpochMs: Long, dayStartMs: Long): Long {
        if (todayTotalAtEpochMs >= dayStartMs) return todayTotalNow(nowEpochMs)
        var live = 0L
        for (i in activeTimers.indices) {
            val t = activeTimers[i]
            if (!t.isRunning) continue
            val delta = nowEpochMs - maxOf(t.runningSinceEpochMs, dayStartMs)
            if (delta > 0L) live += delta
        }
        return live
    }
}
