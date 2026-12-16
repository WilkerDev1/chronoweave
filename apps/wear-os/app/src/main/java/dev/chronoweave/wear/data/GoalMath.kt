package dev.chronoweave.wear.data

import androidx.compose.runtime.Immutable

/**
 * Live goals on the wrist. The base is always the server's value at its own instant; the watch only adds what each
 * matching clock ran afterwards, once per goal, up to the end of the period. Filters come from `scope` and from the
 * entry's own project / tags: never from a name or a color.
 */
object GoalMath {

    /** Whether [timer] counts towards [goal]. Unknown scopes (older server) and Task goals never match locally. */
    fun counts(goal: WearGoalSummary, timer: WearTimer): Boolean {
        val scope = goal.scope ?: return timer.quickActivityId != null && timer.quickActivityId in goal.activityIds
        return when (scope.type) {
            GoalScopeType.ALL -> true
            GoalScopeType.PROJECT -> timer.isScopeKnown && scope.id != null && timer.projectId == scope.id
            GoalScopeType.TAG -> scope.id != null && timer.tagIds?.contains(scope.id) == true
            GoalScopeType.TASK -> false
        }
    }

    /** Credited time at [now]: confirmed base plus the live part of matching running clocks, capped at `until_ms`. */
    fun elapsedNow(goal: WearGoalSummary, timers: List<WearTimer>, now: Long): Long {
        val end = goal.untilEpochMs?.let { minOf(it, now) } ?: now
        var live = 0L
        for (i in timers.indices) {
            val t = timers[i]
            if (!t.isRunning || !counts(goal, t)) continue
            val delta = end - maxOf(t.runningSinceEpochMs, goal.snapshotAtEpochMs)
            if (delta > 0L) live += delta
        }
        return goal.elapsedMs + live
    }

    fun isMet(goal: WearGoalSummary, elapsedMs: Long): Boolean = goal.targetMs > 0L && elapsedMs >= goal.targetMs

    /** True once the goal's own period is over: its figures belong to the past until the next sync. */
    fun isExpired(goal: WearGoalSummary, now: Long): Boolean = goal.untilEpochMs?.let { now >= it } == true

    /**
     * Freezes every live increment into the bases (today's total and goals) right before a local change. Pausing,
     * stopping or reclassifying a clock then never drops — nor counts twice — what it already ran.
     */
    fun consolidate(state: WearState, now: Long): WearState {
        if (!state.hasRunning) return state
        return state.copy(
            todayTotalMs = state.todayTotalNow(now),
            todayTotalAtEpochMs = maxOf(now, state.todayTotalAtEpochMs),
            goals = state.goals.map { g ->
                g.copy(elapsedMs = elapsedNow(g, state.activeTimers, now), snapshotAtEpochMs = maxOf(now, g.snapshotAtEpochMs))
            },
        )
    }

    /** Adds worked time [timer] gained outside its running span (an adjust, an offline gesture) to every matching base. */
    fun credit(state: WearState, timer: WearTimer, deltaMs: Long): WearState {
        if (deltaMs == 0L) return state
        return state.copy(
            todayTotalMs = (state.todayTotalMs + deltaMs).coerceAtLeast(0L),
            goals = state.goals.map { if (counts(it, timer)) it.copy(elapsedMs = (it.elapsedMs + deltaMs).coerceAtLeast(0L)) else it },
        )
    }

    /**
     * A queued reclassification may move history the watch cannot see: until the server answers, the goals it touches
     * are labelled «Pendiente» instead of showing an invented figure.
     */
    fun isRecalcPending(goal: WearGoalSummary, pending: List<PendingWearAction>): Boolean {
        val scope = goal.scope ?: return false
        return pending.any { a ->
            a.type == WearActionType.ASSIGN && when (scope.type) {
                GoalScopeType.PROJECT -> a.projectId != null || a.clearProject
                GoalScopeType.TAG -> a.addTagId == scope.id || a.removeTagId == scope.id
                else -> false
            }
        }
    }

    /** Filters a start from a goal (or a linked pair) must carry; null = the goal is view-only on the watch. */
    @Immutable
    data class StartFilters(val projectId: String? = null, val tagId: String? = null) {
        val isFree: Boolean get() = projectId == null && tagId == null

        /** A running clock that already satisfies these filters («Ver reloj»). */
        fun runningMatch(timers: List<WearTimer>): WearTimer? = timers.firstOrNull { t ->
            t.isRunning && t.isScopeKnown && when {
                isFree -> t.projectId == null && t.tagIds.orEmpty().isEmpty()
                else -> (projectId == null || t.projectId == projectId) && (tagId == null || tagId in t.tagIds.orEmpty())
            }
        }
    }

    fun startFilters(goal: WearGoalSummary, linked: WearGoalSummary? = null): StartFilters? {
        val own = filtersOf(goal) ?: return null
        val other = linked?.let { filtersOf(it) } ?: return own
        return StartFilters(own.projectId ?: other.projectId, own.tagId ?: other.tagId)
    }

    private fun filtersOf(goal: WearGoalSummary): StartFilters? {
        val scope = goal.scope ?: return null
        return when (scope.type) {
            GoalScopeType.ALL -> StartFilters()
            GoalScopeType.PROJECT -> scope.id?.let { StartFilters(projectId = it) }
            GoalScopeType.TAG -> scope.id?.let { StartFilters(tagId = it) }
            GoalScopeType.TASK -> null
        }
    }

    /** Goals that can be read as a second ring next to [goal]: the opposite kind of filter only. */
    fun linkCandidates(goal: WearGoalSummary, goals: List<WearGoalSummary>): List<WearGoalSummary> {
        val wanted = when (goal.scope?.type) {
            GoalScopeType.PROJECT -> GoalScopeType.TAG
            GoalScopeType.TAG -> GoalScopeType.PROJECT
            else -> return emptyList()
        }
        return goals.filter { it.scope?.type == wanted && it.scope.id != null }
    }

    fun linkedGoal(goal: WearGoalSummary, links: List<WearGoalLink>, goals: List<WearGoalSummary>): WearGoalSummary? {
        val id = links.firstOrNull { it.contains(goal.id) }?.other(goal.id) ?: return null
        return goals.firstOrNull { it.id == id }
    }

    /** Links [a] and [b] (one Project goal, one Tag goal); either one leaves its previous pair. Null = not linkable. */
    fun link(a: WearGoalSummary, b: WearGoalSummary, links: List<WearGoalLink>): List<WearGoalLink>? {
        val (project, tag) = when {
            a.scope?.type == GoalScopeType.PROJECT && b.scope?.type == GoalScopeType.TAG -> a to b
            a.scope?.type == GoalScopeType.TAG && b.scope?.type == GoalScopeType.PROJECT -> b to a
            else -> return null
        }
        return links.filterNot { it.contains(project.id) || it.contains(tag.id) } + WearGoalLink(project.id, tag.id)
    }

    /** The account's daily goal for glance surfaces, with progress measured by the same scope as its target. */
    @Immutable
    data class DailyGoal(val targetMs: Long, val goal: WearGoalSummary?) {
        fun elapsedNow(state: WearState, now: Long, dayStartMs: Long): Long =
            if (goal != null) elapsedNow(goal, state.activeTimers, now) else state.todayTotalSince(now, dayStartMs)
    }

    /**
     * An all-scope daily goal, else the legacy `daily_goal_target_ms` — unless that figure is known to come from a
     * goal filtered by project, tag or task, which must not be compared with the whole day's total.
     */
    fun dailyGoal(state: WearState, now: Long): DailyGoal? {
        state.goals.firstOrNull {
            it.scope?.type == GoalScopeType.ALL && it.period == GoalPeriod.DAY && it.periodKnown && it.targetMs > 0L
        }?.let { return if (isExpired(it, now)) null else DailyGoal(it.targetMs, it) }
        val legacy = state.dailyGoalMs?.takeIf { it > 0L } ?: return null
        val filtered = state.goals.any {
            it.period == GoalPeriod.DAY && it.targetMs == legacy && it.scope != null && it.scope.type != GoalScopeType.ALL
        }
        return if (filtered) null else DailyGoal(legacy, null)
    }
}

/** Local midnight without per-tick allocations: the zone math runs only when the day changes. */
object DayClock {
    private class Day(val start: Long, val end: Long, val zone: java.time.ZoneId)

    @Volatile private var cached: Day? = null

    fun startOfDay(nowEpochMs: Long): Long {
        val zone = java.time.ZoneId.systemDefault()
        cached?.let { if (nowEpochMs >= it.start && nowEpochMs < it.end && it.zone == zone) return it.start }
        val date = java.time.Instant.ofEpochMilli(nowEpochMs).atZone(zone).toLocalDate()
        val day = Day(
            date.atStartOfDay(zone).toInstant().toEpochMilli(),
            date.plusDays(1).atStartOfDay(zone).toInstant().toEpochMilli(),
            zone,
        )
        cached = day
        return day.start
    }
}
