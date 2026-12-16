package dev.chronoweave.wear.sync

import dev.chronoweave.wear.data.FREE_TIMER_COLOR_HEX
import dev.chronoweave.wear.data.PendingWearAction
import dev.chronoweave.wear.data.PomodoroPhase
import dev.chronoweave.wear.data.WearPomodoro
import dev.chronoweave.wear.data.SyncChannel
import dev.chronoweave.wear.data.TimerEngine
import dev.chronoweave.wear.data.TimerIntent
import dev.chronoweave.wear.data.WearActionType
import dev.chronoweave.wear.data.WearProject
import dev.chronoweave.wear.data.WearQuickActivity
import dev.chronoweave.wear.data.WearTag
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.data.WearTimer

/**
 * Merges an authoritative snapshot (server or phone) with the watch's unsent actions.
 *
 * 1. Actions listed in `acked_action_ids` leave the queue — unless the snapshot is `stale` (the phone
 *    could not reach the server): then the phone owns delivery, the action is marked [PendingWearAction.phoneAcked]
 *    and keeps being replayed so the optimistic UI does not flicker back to the cached state.
 * 2. Phone-acked actions leave the queue once a fresh phone snapshot reports `pending_phone_actions == 0`.
 * 3. Watch-local ids (`local-<clientActionId>`) are remapped to server ids through `client_ref`.
 * 4. Remaining actions are replayed on top of the snapshot at their original client timestamps,
 *    so the optimistic UI never jumps backwards while offline actions are still in flight.
 */
object Reconciler {

    /**
     * A `stale` snapshot with no timers, favorites, goals or total is the phone admitting it has nothing (not signed
     * in, empty cache). It must never overwrite real data the watch already holds.
     */
    fun isBlankStale(snapshot: SnapshotDto): Boolean =
        snapshot.stale && snapshot.activeTimers.isEmpty() && snapshot.quickActivities.isEmpty() &&
            snapshot.goalsSummary.isEmpty() && snapshot.todayTotalMs == 0L &&
            snapshot.projects.isNullOrEmpty() && snapshot.tags.isNullOrEmpty()

    fun apply(state: WearState, snapshot: SnapshotDto, localNow: Long, channel: SyncChannel): WearState {
        if (isBlankStale(snapshot) && (
                state.activeTimers.isNotEmpty() || state.quickActivities.isNotEmpty() || state.goals.isNotEmpty() ||
                    state.projects.isNotEmpty() || state.tags.isNotEmpty()
                )
        ) {
            // Keep timers / favorites / goals; only record the phone's acks (it now owns those actions) and the error.
            val acked = snapshot.ackedActionIds.toHashSet()
            return state.copy(
                pendingActions = state.pendingActions.map { if (it.clientActionId in acked) it.copy(phoneAcked = true) else it },
                lastSyncChannel = channel,
                lastSyncError = SyncEngine.ERR_OFFLINE,
            )
        }
        val skew = if (snapshot.serverTimeMs > 0) localNow - snapshot.serverTimeMs else 0L
        val previous = state.activeTimers.associateBy { it.id }
        val serverTimers = snapshot.activeTimers.map { dto ->
            val prev = previous[dto.entryId] ?: dto.clientRef?.let { previous[TimerEngine.localTimerId(it)] }
            dto.toModel(snapshot.serverTimeMs, skew, localNow, prev)
        }
        val favorites = snapshot.quickActivities.map { it.toModel() }
        // Projects / tags: an omitted list (older server, or trimmed by the phone to fit the DataItem) keeps the
        // watch's copy, and so does an empty list on a stale or truncated snapshot; only a fresh, complete
        // snapshot may clear them.
        val keepCatalogs = snapshot.stale || snapshot.truncated
        val projects: List<WearProject> = snapshot.projects
            ?.takeUnless { it.isEmpty() && keepCatalogs }
            ?.map { it.toModel() }
            ?: state.projects
        val tags: List<WearTag> = snapshot.tags
            ?.takeUnless { it.isEmpty() && keepCatalogs }
            ?.map { it.toModel() }
            ?: state.tags
        val iconByActivity = favorites.associate { it.id to it.icon }
        val acked = snapshot.ackedActionIds.toHashSet()
        val phoneQueueDrained = channel == SyncChannel.PHONE && !snapshot.stale && snapshot.pendingPhoneActions == 0

        val idMap: Map<String, String> = serverTimers
            .mapNotNull { t -> t.clientRef?.let { TimerEngine.localTimerId(it) to t.id } }
            .toMap()

        val remaining = state.pendingActions
            .mapNotNull { a ->
                when {
                    a.clientActionId in acked -> if (snapshot.stale) a.copy(phoneAcked = true) else null
                    a.phoneAcked && phoneQueueDrained -> null
                    else -> a
                }
            }
            .map { a -> a.copy(timerId = a.timerId?.let { idMap[it] ?: it }) }

        // Timers inherit their favorite's emoji when the server does not send one per entry.
        var timers: List<WearTimer> = serverTimers.map { t ->
            if (t.icon == null && t.quickActivityId != null) t.copy(icon = iconByActivity[t.quickActivityId]) else t
        }
        var selected: String? = state.selectedTimerId?.let { idMap[it] ?: it }
        val catalog = favorites.ifEmpty { state.quickActivities }
        for (action in remaining) {
            val intent = action.toIntent(catalog, projects, tags) ?: continue
            val m = TimerEngine.apply(timers, selected, intent, action.clientTsMs, action.clientActionId)
            timers = m.timers
            selected = m.selectedTimerId
        }
        if (selected != null && timers.none { it.id == selected }) selected = null

        // Pomodoro: a snapshot that carries a session is authoritative; one that does not (older server/phone)
        // keeps the watch's copy, with a local entry id remapped to the server id once the START is acked.
        // Exception (H1): an active wrist FOCUS block the server has not seen yet (different block id) is never
        // replaced by an IDLE server session — that IDLE is an older session, not an answer to this block.
        val wristPomodoro = state.pomodoro?.let { p -> p.copy(entryId = p.entryId?.let { idMap[it] ?: it }) }
        val serverPomodoro = snapshot.pomodoro?.toModel(skew, localNow, state.pomodoro?.activityId)
        val pomodoro = when {
            serverPomodoro == null -> wristPomodoro
            keepWristFocus(wristPomodoro, serverPomodoro) -> wristPomodoro
            else -> serverPomodoro
        }

        return state.copy(
            activeTimers = timers,
            quickActivities = favorites,
            projects = projects,
            tags = tags,
            goals = snapshot.goalsSummary.map { it.toModel(localNow) },
            pendingActions = remaining,
            selectedTimerId = selected,
            todayTotalMs = snapshot.todayTotalMs,
            todayTotalAtEpochMs = localNow,
            dailyGoalMs = snapshot.dailyGoalTargetMs?.takeIf { it > 0 },
            lastSyncEpochMs = localNow,
            lastSyncChannel = channel,
            // A stale phone copy means the phone itself is offline: surface it, the phone will retry.
            lastSyncError = if (snapshot.stale) SyncEngine.ERR_OFFLINE else null,
            pomodoro = pomodoro,
            pomodoroServer = if (snapshot.pomodoro != null) true else state.pomodoroServer,
            accentDarkHex = snapshot.accentDarkHex ?: state.accentDarkHex,
        )
    }

    /**
     * True while the wrist runs a FOCUS block the server snapshot does not describe: the server reports IDLE for a
     * different (older) block. A server FOCUS/break session supersedes it; an IDLE for the *same* block is the
     * server settling it (completed at `due_at` or cancelled) and wins.
     */
    internal fun keepWristFocus(wrist: WearPomodoro?, server: WearPomodoro): Boolean =
        wrist != null && wrist.phase == PomodoroPhase.FOCUS &&
            server.phase == PomodoroPhase.IDLE &&
            (wrist.local || wrist.blockId == null || wrist.blockId != server.blockId)

    private fun PendingWearAction.toIntent(
        catalog: List<WearQuickActivity>,
        projects: List<WearProject>,
        tags: List<WearTag>,
    ): TimerIntent? = when (type) {
        WearActionType.START -> when {
            quickActivityId != null -> {
                val qa = catalog.firstOrNull { it.id == quickActivityId }
                    ?: WearQuickActivity(quickActivityId, title ?: "…", colorHex ?: FREE_TIMER_COLOR_HEX, icon)
                TimerIntent.Start(qa, focusTargetMs)
            }
            projectId != null -> TimerIntent.StartProject(
                projects.firstOrNull { it.id == projectId }
                    ?: WearProject(projectId, title ?: "…", colorHex ?: FREE_TIMER_COLOR_HEX, icon),
                focusTargetMs,
            )
            tagId != null -> TimerIntent.StartTag(
                tags.firstOrNull { it.id == tagId }
                    // The copied title is already "#name".
                    ?: WearTag(tagId, title?.removePrefix("#") ?: "…", colorHex ?: FREE_TIMER_COLOR_HEX, icon),
                focusTargetMs,
            )
            else -> TimerIntent.StartFree(title ?: "…", colorHex ?: FREE_TIMER_COLOR_HEX, focusTargetMs)
        }
        WearActionType.PAUSE -> timerId?.let { TimerIntent.Pause(it) }
        WearActionType.RESUME -> timerId?.let { TimerIntent.Resume(it) }
        WearActionType.STOP -> timerId?.let { TimerIntent.Stop(it) }
        WearActionType.ADJUST -> timerId?.let { TimerIntent.Adjust(it, (adjustDeltaSecs ?: 0L) * 1000L) }
        // Replayed only to keep queue semantics uniform: a bookmark never changes the clock.
        WearActionType.BOOKMARK -> timerId?.let { TimerIntent.Bookmark(it) }
    }
}
