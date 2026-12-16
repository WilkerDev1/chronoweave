package dev.chronoweave.wear.data

import java.util.UUID

/** Side effects triggered after a local mutation has been persisted (surfaces refresh, sync scheduling). */
interface RepositoryEffects {
    /** Called after every persisted change that affects glance surfaces. */
    fun onStateChanged(state: WearState) {}
    /** Called after a user action was queued. [isStop] lets sync hold stops for the Undo window. */
    fun onActionQueued(state: WearState, action: PendingWearAction) {}

    object None : RepositoryEffects
}

/**
 * Single entry point for local timer actions. Every call:
 * 1. applies the intent through [TimerEngine] (instant, works in airplane mode),
 * 2. persists timers + the queued [PendingWearAction] atomically,
 * 3. notifies [effects] (Ongoing Activity, Tile, complications, debounced sync).
 */
class TimerRepository(
    private val store: WearStateStore,
    private val effects: RepositoryEffects = RepositoryEffects.None,
    private val clock: () -> Long = System::currentTimeMillis,
    private val newActionId: () -> String = { UUID.randomUUID().toString() },
) {
    val state get() = store.state

    suspend fun current(): WearState = store.current()

    suspend fun start(activityId: String, focusTargetMs: Long? = null): TimerMutation? {
        val activity = store.current().quickActivities.firstOrNull { it.id == activityId } ?: return null
        return mutate(TimerIntent.Start(activity, focusTargetMs))
    }

    /** Unfiltered free timer (no favorite, project or tag); [title] is the localized "Tiempo libre". */
    suspend fun startFree(title: String, focusTargetMs: Long? = null): TimerMutation? =
        mutate(TimerIntent.StartFree(title = title, focusTargetMs = focusTargetMs))

    suspend fun startProject(projectId: String, focusTargetMs: Long? = null): TimerMutation? {
        val project = store.current().projects.firstOrNull { it.id == projectId } ?: return null
        return mutate(TimerIntent.StartProject(project, focusTargetMs))
    }

    suspend fun startTag(tagId: String, focusTargetMs: Long? = null): TimerMutation? {
        val tag = store.current().tags.firstOrNull { it.id == tagId } ?: return null
        return mutate(TimerIntent.StartTag(tag, focusTargetMs))
    }

    /** One clock linked to [projectId] and / or [tagId]; with neither it is the unfiltered free timer. */
    suspend fun startFiltered(projectId: String?, tagId: String?, freeTitle: String, focusTargetMs: Long? = null): TimerMutation? {
        val s = store.current()
        return when {
            projectId != null && tagId != null ->
                mutate(TimerIntent.StartScoped(s.project(projectId) ?: return null, s.tag(tagId) ?: return null, focusTargetMs))
            projectId != null -> startProject(projectId, focusTargetMs)
            tagId != null -> startTag(tagId, focusTargetMs)
            else -> startFree(freeTitle, focusTargetMs)
        }
    }

    /** Null [projectId] leaves the entry without a project. Returns null (nothing queued) when nothing changes. */
    suspend fun assignProject(timerId: String, projectId: String?): TimerMutation? {
        val project = if (projectId == null) null else store.current().project(projectId) ?: return null
        return mutate(TimerIntent.AssignProject(timerId, project))?.takeIf { it.action != null }
    }

    suspend fun assignTag(timerId: String, tagId: String, add: Boolean): TimerMutation? =
        mutate(TimerIntent.AssignTag(timerId, tagId, add))?.takeIf { it.action != null }

    /** Keeps [draft] (one per destination and kind) until it is saved or discarded. */
    suspend fun keepDraft(draft: WearDraft) {
        store.update { s ->
            s.copy(drafts = (s.drafts.filterNot { it.id == draft.id || (it.kind == draft.kind && it.timerId == draft.timerId) } + draft).takeLast(MAX_DRAFTS))
        }
    }

    suspend fun discardDraft(draftId: String) {
        store.update { s -> s.copy(drafts = s.drafts.filterNot { it.id == draftId }) }
    }

    /** Queues a reviewed title / note for the draft's original entry and drops the draft in the same write. */
    suspend fun saveDraft(draft: WearDraft): TimerMutation? =
        mutate(TimerIntent.SaveText(draft)) { s, m ->
            if (m.action == null) s else s.copy(drafts = s.drafts.filterNot { it.id == draft.id })
        }?.takeIf { it.action != null }

    /** «Combinar»: reads a Project goal and a Tag goal as two rings. Local to this watch. */
    suspend fun linkGoals(goalId: String, otherGoalId: String?) {
        store.update { s ->
            val links = s.goalLinks.filterNot { it.contains(goalId) }
            val a = s.goal(goalId)
            val b = s.goal(otherGoalId)
            s.copy(goalLinks = if (a != null && b != null) GoalMath.link(a, b, links) ?: links else links)
        }
    }

    suspend fun pause(timerId: String) = mutate(TimerIntent.Pause(timerId))
    suspend fun resume(timerId: String) = mutate(TimerIntent.Resume(timerId))
    suspend fun stop(timerId: String) = mutate(TimerIntent.Stop(timerId))
    suspend fun adjust(timerId: String, deltaMs: Long) = mutate(TimerIntent.Adjust(timerId, deltaMs))

    /**
     * «Marca este momento»: persists one BOOKMARK action (own client action id, stable across resends) in the
     * offline queue. Returns null — and queues nothing — when the timer is gone or not running.
     */
    suspend fun bookmark(timerId: String): TimerMutation? = mutate(TimerIntent.Bookmark(timerId))?.takeIf { it.action != null }

    suspend fun toggle(timerId: String): TimerMutation? {
        val t = store.current().timer(timerId) ?: return null
        return if (t.isRunning) pause(timerId) else resume(timerId)
    }

    /**
     * Undo a stop. If the STOP has not left the watch yet (sync holds stops for the Undo window) it is
     * simply dropped from the queue and the timer comes back untouched — no server round-trip at all.
     */
    suspend fun undoStop(mutation: TimerMutation): Boolean {
        val removed = mutation.removed ?: return false
        val stopId = mutation.action?.clientActionId
        var restored = false
        val next = store.update { s ->
            val stillQueued = s.pendingActions.any { it.clientActionId == stopId }
            if (!stillQueued) return@update s
            restored = true
            s.copy(
                activeTimers = TimerEngine.restore(s.activeTimers, removed, mutation.removedIndex),
                pendingActions = s.pendingActions.filterNot { it.clientActionId == stopId },
                selectedTimerId = s.selectedTimerId ?: removed.id,
            )
        }
        if (restored) effects.onStateChanged(next)
        return restored
    }

    suspend fun select(timerId: String?) {
        val before = store.current()
        if (before.selectedTimerId == timerId) return
        val next = store.update { it.copy(selectedTimerId = timerId) }
        effects.onStateChanged(next)
    }

    private suspend fun mutate(
        intent: TimerIntent,
        also: (WearState, TimerMutation) -> WearState = { s, _ -> s },
    ): TimerMutation? {
        val actionId = newActionId()
        val now = clock()
        var mutation: TimerMutation? = null
        val next = store.update { before ->
            val m = TimerEngine.apply(before.activeTimers, before.selectedTimerId, intent, now, actionId)
            mutation = m
            // What the clocks ran until now is frozen into the totals before any of them changes.
            var s = if (m.timers === before.activeTimers) before else GoalMath.consolidate(before, now)
            val adjusted = m.action?.takeIf { it.type == WearActionType.ADJUST }
            if (adjusted != null) {
                before.timer(adjusted.timerId)?.let { s = GoalMath.credit(s, it, (adjusted.adjustDeltaSecs ?: 0L) * 1000L) }
            }
            val changed = s.copy(
                activeTimers = m.timers,
                selectedTimerId = m.selectedTimerId,
                pendingActions = m.action?.let { TimerEngine.enqueue(s.pendingActions, it) } ?: s.pendingActions,
            )
            also(changed, m)
        }
        val m = mutation ?: return null
        effects.onStateChanged(next)
        m.action?.let { effects.onActionQueued(next, it) }
        return m
    }

    companion object {
        const val MAX_DRAFTS = 8
    }
}
