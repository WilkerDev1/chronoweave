package dev.chronoweave.wear.data

/** A local user intent against the timer book. */
sealed interface TimerIntent {
    data class Start(val activity: WearQuickActivity, val focusTargetMs: Long? = null) : TimerIntent
    /** Unfiltered "Tiempo libre": no favorite, project or tag. [title] is the localized fallback name. */
    data class StartFree(
        val title: String,
        val colorHex: String = FREE_TIMER_COLOR_HEX,
        val focusTargetMs: Long? = null,
    ) : TimerIntent
    /** "Por proyecto": a new entry linked to [project]. */
    data class StartProject(val project: WearProject, val focusTargetMs: Long? = null) : TimerIntent
    /** "Por etiqueta": a new entry tagged [tag], titled `#name`. */
    data class StartTag(val tag: WearTag, val focusTargetMs: Long? = null) : TimerIntent
    data class Pause(val timerId: String) : TimerIntent
    data class Resume(val timerId: String) : TimerIntent
    data class Stop(val timerId: String) : TimerIntent
    data class Adjust(val timerId: String, val deltaMs: Long) : TimerIntent
    /** «Marca este momento»: queue a BOOKMARK for a RUNNING timer without touching its clock. */
    data class Bookmark(val timerId: String) : TimerIntent
}

/** What a persisted bookmark captured: the tap instant and the timer's elapsed at that instant (for the banner). */
data class BookmarkMark(val timerId: String, val atEpochMs: Long, val elapsedMs: Long)

/** Copper Ember: the default color of an unfiltered free timer (matches the server's untagged entries). */
const val FREE_TIMER_COLOR_HEX = "#FFAF91"

/** Result of applying an intent: the new timers, the new selection and the action to sync (if any). */
data class TimerMutation(
    val timers: List<WearTimer>,
    val selectedTimerId: String?,
    val action: PendingWearAction?,
    /** Set when a Stop removed a timer, so the UI can offer Undo. */
    val removed: WearTimer? = null,
    val removedIndex: Int = -1,
    /** Set when a Bookmark was queued (drives the confirmation banner and haptic). */
    val bookmark: BookmarkMark? = null,
)

/**
 * Pure, deterministic multi-timer reducer. No Android, no clocks: callers pass `now` and the action id.
 * Every intent touches exactly one timer; all other clocks are preserved bit-for-bit.
 */
object TimerEngine {

    fun localTimerId(clientActionId: String) = "local-$clientActionId"

    fun apply(
        timers: List<WearTimer>,
        selectedTimerId: String?,
        intent: TimerIntent,
        nowEpochMs: Long,
        clientActionId: String,
    ): TimerMutation = when (intent) {
        is TimerIntent.Start -> start(timers, selectedTimerId, intent, nowEpochMs, clientActionId)
        is TimerIntent.StartFree -> startTarget(
            timers, selectedTimerId, nowEpochMs, clientActionId, intent.title, intent.colorHex, icon = null,
            focusTargetMs = intent.focusTargetMs,
        )
        is TimerIntent.StartProject -> startTarget(
            timers, selectedTimerId, nowEpochMs, clientActionId, intent.project.name, intent.project.colorHex, intent.project.icon,
            focusTargetMs = intent.focusTargetMs, projectId = intent.project.id,
        )
        is TimerIntent.StartTag -> startTarget(
            timers, selectedTimerId, nowEpochMs, clientActionId, intent.tag.timerTitle, intent.tag.colorHex, intent.tag.icon,
            focusTargetMs = intent.focusTargetMs, tagId = intent.tag.id,
        )
        is TimerIntent.Pause -> pause(timers, selectedTimerId, intent.timerId, nowEpochMs, clientActionId)
        is TimerIntent.Resume -> resume(timers, selectedTimerId, intent.timerId, nowEpochMs, clientActionId)
        is TimerIntent.Stop -> stop(timers, selectedTimerId, intent.timerId, nowEpochMs, clientActionId)
        is TimerIntent.Adjust -> adjust(timers, selectedTimerId, intent.timerId, intent.deltaMs, nowEpochMs, clientActionId)
        is TimerIntent.Bookmark -> bookmark(timers, selectedTimerId, intent.timerId, nowEpochMs, clientActionId)
    }

    private fun start(
        timers: List<WearTimer>,
        selected: String?,
        intent: TimerIntent.Start,
        now: Long,
        actionId: String,
    ): TimerMutation {
        val existing = timers.firstOrNull { it.quickActivityId == intent.activity.id }
        if (existing != null) {
            // A favorite that is already active: focus its row; resume it if it was paused.
            return if (existing.isRunning) {
                TimerMutation(timers, existing.id, action = null)
            } else {
                resume(timers, existing.id, existing.id, now, actionId)
            }
        }
        val timer = WearTimer(
            id = localTimerId(actionId),
            title = intent.activity.title,
            colorHex = intent.activity.colorHex,
            state = TimerState.RUNNING,
            accumulatedMs = 0L,
            runningSinceEpochMs = now,
            focusTargetMs = intent.focusTargetMs,
            quickActivityId = intent.activity.id,
            startedAtEpochMs = now,
            clientRef = actionId,
            icon = intent.activity.icon,
        )
        val action = PendingWearAction(
            clientActionId = actionId,
            type = WearActionType.START,
            timerId = timer.id,
            quickActivityId = intent.activity.id,
            focusTargetMs = intent.focusTargetMs,
            clientTsMs = now,
            title = intent.activity.title,
            colorHex = intent.activity.colorHex,
        )
        return TimerMutation(timers + timer, timer.id, action)
    }

    /**
     * Free / project / tag start: always a NEW clock (several free timers may coexist; no favorite to dedupe on).
     * Replaying the same START (same client action id) never duplicates it: the existing clock is just focused.
     */
    private fun startTarget(
        timers: List<WearTimer>,
        selected: String?,
        now: Long,
        actionId: String,
        title: String,
        colorHex: String,
        icon: String?,
        focusTargetMs: Long?,
        projectId: String? = null,
        tagId: String? = null,
    ): TimerMutation {
        timers.firstOrNull { it.clientRef == actionId || it.id == localTimerId(actionId) }?.let {
            return TimerMutation(timers, it.id, action = null)
        }
        val timer = WearTimer(
            id = localTimerId(actionId),
            title = title,
            colorHex = colorHex,
            state = TimerState.RUNNING,
            accumulatedMs = 0L,
            runningSinceEpochMs = now,
            focusTargetMs = focusTargetMs,
            quickActivityId = null,
            startedAtEpochMs = now,
            clientRef = actionId,
            icon = icon,
        )
        val action = PendingWearAction(
            clientActionId = actionId,
            type = WearActionType.START,
            timerId = timer.id,
            projectId = projectId,
            tagId = tagId,
            focusTargetMs = focusTargetMs,
            clientTsMs = now,
            title = title,
            colorHex = colorHex,
            icon = icon,
        )
        return TimerMutation(timers + timer, timer.id, action)
    }

    private fun pause(timers: List<WearTimer>, selected: String?, id: String, now: Long, actionId: String): TimerMutation {
        val target = timers.firstOrNull { it.id == id } ?: return TimerMutation(timers, selected, null)
        if (!target.isRunning) return TimerMutation(timers, selected, null)
        val paused = target.copy(state = TimerState.PAUSED, accumulatedMs = target.currentElapsedMs(now), runningSinceEpochMs = now)
        return TimerMutation(
            timers.replace(paused), selected,
            PendingWearAction(actionId, WearActionType.PAUSE, timerId = id, clientTsMs = now),
        )
    }

    private fun resume(timers: List<WearTimer>, selected: String?, id: String, now: Long, actionId: String): TimerMutation {
        val target = timers.firstOrNull { it.id == id } ?: return TimerMutation(timers, selected, null)
        if (target.isRunning) return TimerMutation(timers, selected, null)
        // Rebase: the paused span is excluded because accumulatedMs is frozen and the anchor moves to now.
        val running = target.copy(state = TimerState.RUNNING, runningSinceEpochMs = now)
        return TimerMutation(
            timers.replace(running), selected ?: id,
            PendingWearAction(actionId, WearActionType.RESUME, timerId = id, clientTsMs = now),
        )
    }

    private fun stop(timers: List<WearTimer>, selected: String?, id: String, now: Long, actionId: String): TimerMutation {
        val index = timers.indexOfFirst { it.id == id }
        if (index < 0) return TimerMutation(timers, selected, null)
        val removed = timers[index]
        val remaining = timers.filterNot { it.id == id }
        return TimerMutation(
            remaining,
            if (selected == id) null else selected,
            PendingWearAction(actionId, WearActionType.STOP, timerId = id, clientTsMs = now),
            // Frozen snapshot rebased on `now`, so Undo restores the clock without double counting.
            removed = removed.copy(accumulatedMs = removed.currentElapsedMs(now), runningSinceEpochMs = now),
            removedIndex = index,
        )
    }

    private fun adjust(
        timers: List<WearTimer>,
        selected: String?,
        id: String,
        deltaMs: Long,
        now: Long,
        actionId: String,
    ): TimerMutation {
        val target = timers.firstOrNull { it.id == id } ?: return TimerMutation(timers, selected, null)
        val before = target.currentElapsedMs(now)
        val after = (before + deltaMs).coerceAtLeast(0L)
        val applied = after - before
        // The wire carries whole seconds and rejects a zero delta: a sub-second change cannot be synced.
        if (applied / 1000L == 0L) return TimerMutation(timers, selected, null)
        // Rebase both states on `now` so running clocks keep ticking from the adjusted value with zero drift.
        val adjusted = target.copy(accumulatedMs = after, runningSinceEpochMs = now)
        return TimerMutation(
            timers.replace(adjusted), selected,
            PendingWearAction(actionId, WearActionType.ADJUST, timerId = id, adjustDeltaSecs = applied / 1000L, clientTsMs = now),
        )
    }

    /**
     * «Marca este momento». Only a RUNNING timer can be bookmarked (the server requires an active span at the tap).
     * The timers are returned untouched: a bookmark never changes state, elapsed or anchors.
     */
    private fun bookmark(timers: List<WearTimer>, selected: String?, id: String, now: Long, actionId: String): TimerMutation {
        val target = timers.firstOrNull { it.id == id } ?: return TimerMutation(timers, selected, null)
        if (!target.isRunning) return TimerMutation(timers, selected, null)
        return TimerMutation(
            timers, selected,
            PendingWearAction(actionId, WearActionType.BOOKMARK, timerId = id, clientTsMs = now),
            bookmark = BookmarkMark(id, now, target.currentElapsedMs(now)),
        )
    }

    /** Re-inserts a stopped timer at its original position (Undo). Elapsed keeps counting if it was running. */
    fun restore(timers: List<WearTimer>, timer: WearTimer, index: Int): List<WearTimer> {
        if (timers.any { it.id == timer.id }) return timers
        val at = index.coerceIn(0, timers.size)
        return timers.toMutableList().apply { add(at, timer) }
    }

    /**
     * Appends [action] to the queue, coalescing consecutive ADJUSTs of the same timer
     * (bezel scrubbing commits once, but repeated commits should still cost one round-trip).
     * Only the queue TAIL merges, so an ADJUST never merges across a BOOKMARK (or anything else), and BOOKMARKs
     * themselves are never coalesced: every gesture is its own line in the notes.
     */
    fun enqueue(queue: List<PendingWearAction>, action: PendingWearAction): List<PendingWearAction> {
        val last = queue.lastOrNull()
        if (action.type == WearActionType.ADJUST && last != null &&
            last.type == WearActionType.ADJUST && last.timerId == action.timerId && last.attempts == 0 && last.sentAtMs == null
        ) {
            val merged = last.copy(adjustDeltaSecs = (last.adjustDeltaSecs ?: 0L) + (action.adjustDeltaSecs ?: 0L), clientTsMs = action.clientTsMs)
            return if (merged.adjustDeltaSecs == 0L) queue.dropLast(1) else queue.dropLast(1) + merged
        }
        return queue + action
    }

    private fun List<WearTimer>.replace(t: WearTimer) = map { if (it.id == t.id) t else it }
}
