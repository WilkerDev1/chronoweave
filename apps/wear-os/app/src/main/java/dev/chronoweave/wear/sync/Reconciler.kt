package dev.chronoweave.wear.sync

import dev.chronoweave.wear.data.PendingWearAction
import dev.chronoweave.wear.data.SyncChannel
import dev.chronoweave.wear.data.TimerEngine
import dev.chronoweave.wear.data.TimerIntent
import dev.chronoweave.wear.data.WearActionType
import dev.chronoweave.wear.data.WearQuickActivity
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

    fun apply(state: WearState, snapshot: SnapshotDto, localNow: Long, channel: SyncChannel): WearState {
        val skew = if (snapshot.serverTimeMs > 0) localNow - snapshot.serverTimeMs else 0L
        val previous = state.activeTimers.associateBy { it.id }
        val serverTimers = snapshot.activeTimers.map { dto ->
            val prev = previous[dto.entryId] ?: dto.clientRef?.let { previous[TimerEngine.localTimerId(it)] }
            dto.toModel(snapshot.serverTimeMs, skew, localNow, prev)
        }
        val favorites = snapshot.quickActivities.map { it.toModel() }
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

        var timers: List<WearTimer> = serverTimers
        var selected: String? = state.selectedTimerId?.let { idMap[it] ?: it }
        val catalog = favorites.ifEmpty { state.quickActivities }
        for (action in remaining) {
            val intent = action.toIntent(catalog) ?: continue
            val m = TimerEngine.apply(timers, selected, intent, action.clientTsMs, action.clientActionId)
            timers = m.timers
            selected = m.selectedTimerId
        }
        if (selected != null && timers.none { it.id == selected }) selected = null

        return state.copy(
            activeTimers = timers,
            quickActivities = favorites,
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
        )
    }

    private fun PendingWearAction.toIntent(catalog: List<WearQuickActivity>): TimerIntent? = when (type) {
        WearActionType.START -> {
            val qa = catalog.firstOrNull { it.id == quickActivityId }
                ?: quickActivityId?.let { WearQuickActivity(it, title ?: "…", colorHex ?: "#FFAF91") }
            qa?.let { TimerIntent.Start(it, focusTargetMs) }
        }
        WearActionType.PAUSE -> timerId?.let { TimerIntent.Pause(it) }
        WearActionType.RESUME -> timerId?.let { TimerIntent.Resume(it) }
        WearActionType.STOP -> timerId?.let { TimerIntent.Stop(it) }
        WearActionType.ADJUST -> timerId?.let { TimerIntent.Adjust(it, (adjustDeltaSecs ?: 0L) * 1000L) }
    }
}
