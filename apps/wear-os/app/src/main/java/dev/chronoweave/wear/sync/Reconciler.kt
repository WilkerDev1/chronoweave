package dev.chronoweave.wear.sync

import dev.chronoweave.wear.data.DayClock
import dev.chronoweave.wear.data.DraftKind
import dev.chronoweave.wear.data.FREE_TIMER_COLOR_HEX
import dev.chronoweave.wear.data.GoalMath
import dev.chronoweave.wear.data.PendingWearAction
import dev.chronoweave.wear.data.PomodoroPhase
import dev.chronoweave.wear.data.WearPomodoro
import dev.chronoweave.wear.data.SyncChannel
import dev.chronoweave.wear.data.TimerEngine
import dev.chronoweave.wear.data.TimerIntent
import dev.chronoweave.wear.data.WearActionType
import dev.chronoweave.wear.data.WearDay
import dev.chronoweave.wear.data.WearDraft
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
 *    so the optimistic UI never jumps backwards while offline actions are still in flight; what they add to (or take
 *    from) the clocks is credited once to today's total and to the matching goals.
 * 5. A permanent rejection (`rejected_action_ids`) prevails over any ack: the action leaves the queue, a refused
 *    title or note comes back as a draft, and independent actions keep flowing.
 * 6. The base revision of queued edits only moves on with this watch's own confirmed actions; a foreign change in
 *    between leaves it behind, so the server answers with a conflict instead of a silent overwrite.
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
            rewindable(dto.toModel(snapshot.serverTimeMs, skew, localNow, prev), dto, snapshot.serverTimeMs, skew, state.pendingActions)
        }
        val serverElapsed = serverTimers.associate { it.id to it.currentElapsedMs(localNow) }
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

        // A trimmed packet never proves that an absent clock ended: keep it exactly as the watch shows it.
        val carried: List<WearTimer> = if (!snapshot.truncated) emptyList() else state.activeTimers.filter { t ->
            val mapped = idMap[t.id] ?: t.id
            serverTimers.none { it.id == mapped || (t.clientRef != null && it.clientRef == t.clientRef) }
        }
        val carriedIds = carried.mapTo(HashSet()) { it.id }

        val rejected = snapshot.rejectedActionIds.toHashSet()
        val refused = state.pendingActions.filter { it.clientActionId in rejected }
        /** Own actions the server has just confirmed, per entry: the only thing that moves an edit's base revision. */
        val confirmed = HashMap<String, Int>()
        val kept = state.pendingActions
            .mapNotNull { a ->
                when {
                    a.clientActionId in rejected -> null
                    a.clientActionId in acked -> if (snapshot.stale) a.copy(phoneAcked = true) else null
                    a.phoneAcked && phoneQueueDrained -> null
                    else -> a
                }.also { left ->
                    if (left == null && a.clientActionId !in rejected) {
                        a.timerId?.let { id -> confirmed.merge(idMap[id] ?: id, 1, Int::plus) }
                    }
                }
            }
            .map { a -> a.copy(timerId = a.timerId?.let { idMap[it] ?: it }) }
        val revisions = serverTimers.associate { it.id to it.revision }
        val remaining = kept.map { a -> a.rebasedOn(revisions[a.timerId], confirmed[a.timerId] ?: 0) }

        // Timers inherit their favorite's emoji when the server does not send one per entry.
        var timers: List<WearTimer> = serverTimers.map { t ->
            if (t.icon == null && t.quickActivityId != null) t.copy(icon = iconByActivity[t.quickActivityId]) else t
        } + carried
        val ended = ArrayList<WearTimer>()
        var selected: String? = state.selectedTimerId?.let { idMap[it] ?: it }
        val catalog = favorites.ifEmpty { state.quickActivities }
        for (action in remaining) {
            // Carried clocks already include their queued gestures.
            if (action.timerId in carriedIds) continue
            val intent = action.toIntent(catalog, projects, tags) ?: continue
            val m = TimerEngine.apply(timers, selected, intent, action.clientTsMs, action.clientActionId)
            timers = m.timers
            selected = m.selectedTimerId
            m.removed?.let { ended += it }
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

        val goals = snapshot.goalsSummary.map { dto ->
            val goal = dto.toModel(localNow, skew)
            // A trimmed or cached packet may lose the filters: keep the confirmed ones of the same goal.
            if (goal.scope == null && keepCatalogs) goal.copy(scope = state.goal(goal.id)?.scope) else goal
        }
        val next = state.copy(
            activeTimers = timers,
            quickActivities = favorites,
            projects = projects,
            tags = tags,
            goals = goals,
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
            capsPhone = if (channel == SyncChannel.PHONE) capsOf(snapshot, state.capsPhone) else state.capsPhone,
            capsDirect = if (channel == SyncChannel.DIRECT) capsOf(snapshot, state.capsDirect) else state.capsDirect,
            hilo = nextHilo(state, snapshot, skew, localNow),
            drafts = withRefusedTexts(state, refused).map { d -> idMap[d.timerId]?.let { d.copy(timerId = it) } ?: d },
        )
        return creditReplay(next, ended, serverElapsed, carriedIds, localNow)
    }

    /** Absent on a fresh, complete snapshot = classic contract; a cached or trimmed one proves nothing. */
    private fun capsOf(snapshot: SnapshotDto, previous: Int): Int =
        snapshot.wearCaps ?: if (snapshot.stale || snapshot.truncated) previous else 0

    /**
     * Omitted: the last dated picture stays, only while its own day lasts. Older than the one held (a cached phone
     * copy): ignored. Complete and empty: replaces it. Yesterday is never carried into today.
     */
    internal fun nextHilo(state: WearState, snapshot: SnapshotDto, skew: Long, localNow: Long): WearDay? {
        val held = state.hilo?.takeIf { it.isCurrent(localNow) }
        val asOf = snapshot.serverTimeMs.takeIf { it > 0L } ?: localNow
        val fresh = parseHilo(snapshot.hilo, asOf, if (snapshot.stale) 0L else skew)?.takeIf { it.isCurrent(localNow) } ?: return held
        return if (held != null && held.dayStartMs == fresh.dayStartMs && held.asOfMs > fresh.asOfMs) held else fresh
    }

    /** Refused titles and notes come back as drafts for their original entry. */
    private fun withRefusedTexts(state: WearState, refused: List<PendingWearAction>): List<WearDraft> {
        var drafts = state.drafts
        for (a in refused) {
            val draft = a.toRejectedDraft(state) ?: continue
            drafts = drafts.filterNot { it.id == draft.id } + draft
        }
        return drafts
    }

    internal fun PendingWearAction.toRejectedDraft(state: WearState): WearDraft? {
        val kind = when (type) {
            WearActionType.TITLE -> DraftKind.TITLE
            WearActionType.NOTE -> DraftKind.NOTE
            else -> return null
        }
        val id = timerId ?: return null
        return WearDraft(
            id = clientActionId, kind = kind, timerId = id, timerTitle = title ?: state.timer(id)?.title.orEmpty(), text = text ?: return null,
            entryRef = entryRef, ifRevision = ifRevision, rejected = true, createdAtEpochMs = clientTsMs,
        )
    }

    /**
     * Moves an edit's base revision past [ownConfirmed] actions of this watch that the server has just applied. A
     * larger jump means somebody else changed the entry: the base stays, and the server will report the conflict.
     */
    internal fun PendingWearAction.rebasedOn(revision: Long?, ownConfirmed: Int): PendingWearAction {
        if (revision == null || !needsRevision || ifRevision == revision) return this
        val base = ifRevision ?: return copy(ifRevision = revision)
        return if (ownConfirmed > 0 && revision - base in 1L..ownConfirmed.toLong()) copy(ifRevision = revision) else this
    }

    /**
     * A running server clock with a queued earlier pause / stop is expressed from the start of its current span, so
     * replaying the gesture at its original time gives what was really worked, not everything up to the reconnection.
     */
    private fun rewindable(timer: WearTimer, dto: TimerDto, serverTimeMs: Long, skew: Long, queue: List<PendingWearAction>): WearTimer {
        val since = dto.runningSinceMs ?: return timer
        val elapsed = dto.elapsedMs ?: return timer
        if (!timer.isRunning || serverTimeMs <= 0L || since > serverTimeMs) return timer
        val localId = timer.clientRef?.let { TimerEngine.localTimerId(it) }
        val rewinds = queue.any { a ->
            (a.timerId == timer.id || (localId != null && a.timerId == localId)) && a.clientTsMs < timer.runningSinceEpochMs &&
                (a.type == WearActionType.PAUSE || a.type == WearActionType.STOP)
        }
        if (!rewinds) return timer
        return timer.copy(
            accumulatedMs = (elapsed - (serverTimeMs - since)).coerceAtLeast(0L),
            runningSinceEpochMs = since + skew,
        )
    }

    /** Credits to today and to the goals what queued gestures changed on top of the server's own figures. */
    private fun creditReplay(
        state: WearState,
        ended: List<WearTimer>,
        serverElapsed: Map<String, Long>,
        carriedIds: Set<String>,
        localNow: Long,
    ): WearState {
        var s = state
        val today = (localNow - DayClock.startOfDay(localNow)).coerceAtLeast(0L)
        for (t in state.activeTimers + ended) {
            if (t.id in carriedIds) continue
            val own = t.currentElapsedMs(localNow)
            val delta = own - (serverElapsed[t.id] ?: 0L)
            if (delta == 0L) continue
            // From here on the live part is measured from `localNow`.
            s = GoalMath.credit(s, t, delta.coerceAtMost(today))
        }
        return s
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
            projectId != null && tagId != null -> TimerIntent.StartScoped(
                projects.firstOrNull { it.id == projectId }
                    ?: WearProject(projectId, title ?: "…", colorHex ?: FREE_TIMER_COLOR_HEX, icon),
                tags.firstOrNull { it.id == tagId } ?: WearTag(tagId, "…", FREE_TIMER_COLOR_HEX),
                focusTargetMs,
            )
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
        WearActionType.ASSIGN -> timerId?.let { id ->
            val tag = addTagId ?: removeTagId
            when {
                tag != null -> TimerIntent.AssignTag(id, tag, add = addTagId != null)
                clearProject -> TimerIntent.AssignProject(id, null)
                projectId != null -> TimerIntent.AssignProject(
                    id, projects.firstOrNull { it.id == projectId } ?: WearProject(projectId, "", colorHex ?: FREE_TIMER_COLOR_HEX),
                )
                else -> null
            }
        }
        // Only the title shows on the clock; a note is never displayed by the watch.
        WearActionType.TITLE -> timerId?.let { id ->
            text?.let { TimerIntent.SaveText(WearDraft(clientActionId, DraftKind.TITLE, id, "", it, entryRef)) }
        }
        WearActionType.NOTE -> null
    }
}
