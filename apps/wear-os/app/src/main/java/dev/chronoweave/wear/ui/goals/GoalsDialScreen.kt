package dev.chronoweave.wear.ui.goals

import androidx.annotation.StringRes
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.wear.compose.material3.ButtonDefaults
import androidx.wear.compose.material3.CompactButton
import androidx.wear.compose.material3.EdgeButton
import androidx.wear.compose.material3.EdgeButtonSize
import androidx.wear.compose.material3.Icon
import androidx.wear.compose.material3.ScreenScaffold
import androidx.wear.compose.material3.Text
import dev.chronoweave.wear.R
import dev.chronoweave.wear.data.GoalMath
import dev.chronoweave.wear.data.GoalPeriod
import dev.chronoweave.wear.data.GoalScopeType
import dev.chronoweave.wear.data.Pacing
import dev.chronoweave.wear.data.TimeMath
import dev.chronoweave.wear.data.WearGoalScope
import dev.chronoweave.wear.data.WearGoalSummary
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.ui.components.DialInk
import dev.chronoweave.wear.ui.components.DialType
import dev.chronoweave.wear.ui.components.FixedScreenScrollInfo
import dev.chronoweave.wear.ui.components.LocalNowState
import dev.chronoweave.wear.ui.components.bezelSteps
import dev.chronoweave.wear.ui.components.rememberChronoHaptics
import dev.chronoweave.wear.ui.components.verticalSteps
import dev.chronoweave.wear.ui.theme.ChronoType
import dev.chronoweave.wear.ui.theme.LocalChronoAccent
import dev.chronoweave.wear.ui.theme.LocalChronoOnAccent

/** Degrees of rim left open at 12 o'clock for the curved system clock (≈ its width on a 192–227dp round). */
const val CLOCK_GAP_DEG = 48f

/** Synthetic entry for accounts that only sync a daily target. */
private const val DAILY_ID = "_daily"

/** Goals shown on the dial: server goals, or the daily total goal as a synthetic entry. */
fun dialGoals(state: WearState): List<WearGoalSummary> {
    if (state.goals.isNotEmpty()) return state.goals
    val daily = state.dailyGoalMs ?: return emptyList()
    return listOf(
        WearGoalSummary(
            id = DAILY_ID,
            title = "",
            period = GoalPeriod.DAY,
            elapsedMs = state.todayTotalMs,
            targetMs = daily,
            activityIds = emptyList(),
            snapshotAtEpochMs = state.todayTotalAtEpochMs,
            scope = WearGoalScope(GoalScopeType.ALL),
        ),
    )
}

/** Period badge shown above a goal's title: Hoy · Semana · Mes · Período (Today · Week · Month · Range). */
@StringRes
fun goalPeriodLabelRes(period: GoalPeriod): Int = when (period) {
    GoalPeriod.DAY -> R.string.goal_today
    GoalPeriod.WEEK -> R.string.goal_week
    GoalPeriod.MONTH -> R.string.goal_month
    GoalPeriod.CUSTOM -> R.string.goal_custom
}

/** Pacing badge text: Cumplido · Adelantado · En ritmo · Atrasado (Met · Ahead · On track · Behind). */
@StringRes
fun pacingLabelRes(pacing: Pacing): Int = when (pacing) {
    Pacing.MET -> R.string.pacing_met
    Pacing.AHEAD -> R.string.pacing_ahead
    Pacing.ON_TRACK -> R.string.pacing_on_track
    Pacing.BEHIND -> R.string.pacing_behind
}

/** What the wrist can vouch for about one goal at one minute. */
private class GoalReading(val goal: WearGoalSummary, val elapsedMs: Long, val pending: Boolean, val expired: Boolean, val pacing: Pacing) {
    val met: Boolean get() = GoalMath.isMet(goal, elapsedMs)
    val fraction: Float get() = TimeMath.fraction(elapsedMs, goal.targetMs)
}

private fun read(goal: WearGoalSummary, state: WearState, now: Long): GoalReading {
    val elapsed = if (goal.id == DAILY_ID) state.todayTotalNow(now) else GoalMath.elapsedNow(goal, state.activeTimers, now)
    // The server's pacing describes its own instant: once the goal moved on the wrist, the wrist computes it.
    val pacing = goal.pacing?.takeIf { elapsed == goal.elapsedMs || goal.period == GoalPeriod.CUSTOM && elapsed < goal.targetMs }
        ?: TimeMath.pacing(elapsed, goal.targetMs, TimeMath.periodProgress(goal.period, now))
    return GoalReading(goal, elapsed, GoalMath.isRecalcPending(goal, state.pendingActions), GoalMath.isExpired(goal, now), pacing)
}

/**
 * Two rings, one start. The bezel walks the goals by id: the outer 4 dp arc is the chosen one, the inner 2 dp arc the
 * goal combined with it. A tap on the centre alternates the figures (and reads the second goal); «▶ Iniciar» starts a
 * single clock that carries the filters of both. Nothing is added up across goals and no common target is invented.
 */
@Composable
fun GoalsDialScreen(
    state: WearState,
    onStart: (projectId: String?, tagId: String?) -> Unit,
    onOpenActive: (timerId: String) -> Unit,
    onLink: (goalId: String, otherGoalId: String?) -> Unit,
    nowState: State<Long> = LocalNowState.current,
) {
    val goals = remember(state.goals, state.dailyGoalMs, state.todayTotalMs, state.todayTotalAtEpochMs) { dialGoals(state) }
    val haptic = rememberChronoHaptics()
    val accent = LocalChronoAccent.current
    var shownId by rememberSaveable { mutableStateOf<String?>(null) }
    /** Non-null while «Combinar» asks for the second goal. */
    var candidateId by rememberSaveable { mutableStateOf<String?>(null) }
    /** 0 = total and pace, 1 = what is left, 2 = the combined goal. */
    var reading by rememberSaveable { mutableStateOf(0) }

    val index = goals.indexOfFirst { it.id == shownId }.coerceAtLeast(0)
    val goal = goals.getOrNull(index)
    val linked = remember(goal, state.goalLinks, state.goals) { goal?.let { GoalMath.linkedGoal(it, state.goalLinks, state.goals) } }
    val candidates = remember(goal, state.goals) { goal?.let { GoalMath.linkCandidates(it, state.goals) }.orEmpty() }
    val candidate = candidates.firstOrNull { it.id == candidateId }
    val filters = goal?.let { GoalMath.startFilters(it, linked) }
    val match = filters?.runningMatch(state.activeTimers)
    LaunchedEffect(goal?.id) { reading = 0; candidateId = null }

    val onStep: (Int) -> Unit = { steps ->
        when {
            candidate != null -> if (candidates.size > 1) {
                candidateId = candidates[(candidates.indexOf(candidate) + steps).mod(candidates.size)].id
                haptic.segment()
            }
            goals.size > 1 -> {
                shownId = goals[(index + steps).mod(goals.size)].id
                haptic.segment()
            }
        }
    }

    ScreenScaffold(
        scrollInfoProvider = FixedScreenScrollInfo,
        edgeButton = {
            val sage = ButtonDefaults.buttonColors(containerColor = DialInk.sage, contentColor = DialInk.onSage)
            val copper = ButtonDefaults.buttonColors(containerColor = accent, contentColor = LocalChronoOnAccent.current)
            val viewOnly = goal != null && filters == null
            EdgeButton(
                onClick = {
                    when {
                        goal != null && candidate != null -> { haptic.confirm(); onLink(goal.id, candidate.id); candidateId = null }
                        match != null -> { haptic.segment(); onOpenActive(match.id) }
                        else -> { haptic.confirm(); onStart(filters?.projectId, filters?.tagId) }
                    }
                },
                enabled = !viewOnly || candidate != null,
                buttonSize = EdgeButtonSize.ExtraSmall,
                colors = if (candidate != null) sage else if (match != null) ButtonDefaults.filledTonalButtonColors() else copper,
            ) {
                Text(
                    stringResource(
                        when {
                            candidate != null -> R.string.goal_combine
                            viewOnly -> R.string.goal_view_only
                            match != null -> R.string.action_see_clock
                            else -> R.string.action_start
                        },
                    ),
                    style = ChronoType.edge, maxLines = 1,
                )
            }
        },
    ) { _ ->
        Box(
            Modifier
                .fillMaxSize()
                .verticalSteps(enabled = goals.isNotEmpty(), onStep = onStep)
                .bezelSteps(enabled = goals.isNotEmpty(), haptics = false, onStep = onStep),
            contentAlignment = Alignment.Center,
        ) {
            if (goal == null) {
                Text(
                    stringResource(R.string.goals_empty), style = ChronoType.name, color = DialInk.name, textAlign = TextAlign.Center,
                    modifier = Modifier.padding(horizontal = 36.dp).padding(bottom = 24.dp),
                )
                return@Box
            }
            // Whole minutes are enough here: the per-second tick never recomposes this screen.
            val minute by remember(nowState) { derivedStateOf { nowState.value / 60_000L } }
            val second = candidate ?: linked
            val own = remember(goal, state, minute) { read(goal, state, minute * 60_000L) }
            val other = remember(second, state, minute) { second?.let { read(it, state, minute * 60_000L) } }
            GoalRings(
                main = own.fraction,
                mainInk = if (own.met) DialInk.sage else accent,
                second = other?.fraction,
                secondInk = if (other?.met == true) DialInk.sage else accent,
            )
            DialType {
                GoalCentre(
                    own = own, other = other, place = index + 1, count = goals.size,
                    reading = if (candidate != null) 2 else reading,
                    onRead = { reading = (reading + 1) % (if (other != null) 3 else 2); haptic.tick() },
                    onStep = onStep,
                ) {
                    if (candidate != null) {
                        Text(stringResource(R.string.goal_combine_pick), style = ChronoType.meta, color = DialInk.sage, maxLines = 1)
                    } else if (linked != null || candidates.isNotEmpty()) {
                        CompactButton(
                            onClick = {
                                haptic.segment()
                                if (linked != null) onLink(goal.id, null) else candidateId = candidates.first().id
                            },
                            icon = { Icon(painterResource(R.drawable.ic_link), contentDescription = null, modifier = Modifier.size(14.dp)) },
                            label = { Text(stringResource(if (linked != null) R.string.goal_uncombine else R.string.goal_combine), style = ChronoType.meta, maxLines = 1) },
                            colors = ButtonDefaults.filledTonalButtonColors(),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun GoalCentre(
    own: GoalReading,
    other: GoalReading?,
    place: Int,
    count: Int,
    reading: Int,
    onRead: () -> Unit,
    onStep: (Int) -> Unit,
    footer: @Composable () -> Unit,
) {
    val unit = LocalConfiguration.current.screenWidthDp / 192f
    val shown = if (reading == 2 && other != null) other else own
    val goal = shown.goal
    val title = goal.title.ifBlank { stringResource(R.string.goals) }
    // No (or an unknown) period from the server: no badge, rather than a wrong "Hoy" on a monthly goal.
    val period = if (goal.periodKnown) stringResource(goalPeriodLabelRes(goal.period)) else null
    val top = listOfNotNull(period, if (count > 1 && shown === own) stringResource(R.string.goal_position, place, count) else null).joinToString(" · ")
    val progress = stringResource(R.string.goal_progress, TimeMath.hm(shown.elapsedMs), TimeMath.hm(goal.targetMs))
    val left = goal.targetMs - shown.elapsedMs
    val remaining = if (left > 0L) stringResource(R.string.goal_remaining, TimeMath.compact(left)) else stringResource(R.string.goal_excess, TimeMath.compact(-left))
    val pace = when {
        shown.pending -> stringResource(R.string.goal_pending)
        shown.expired -> stringResource(R.string.goal_expired)
        else -> stringResource(pacingLabelRes(shown.pacing))
    }
    val paceInk: Color = when {
        shown.pending || shown.expired -> DialInk.ochre
        shown.met || shown.pacing == Pacing.AHEAD -> DialInk.sage
        shown.pacing == Pacing.BEHIND -> DialInk.ochre
        else -> DialInk.name
    }
    val nextLabel = stringResource(R.string.deck_next)
    val previousLabel = stringResource(R.string.deck_previous)
    Column(
        Modifier.widthIn(max = (138 * unit).dp).padding(top = 22.dp, bottom = 46.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        Column(
            Modifier
                .clickable(interactionSource = null, indication = null, onClickLabel = stringResource(R.string.goal_toggle), role = Role.Button, onClick = onRead)
                .semantics(mergeDescendants = true) {
                    liveRegion = LiveRegionMode.Polite
                    contentDescription = listOfNotNull(title, top.ifEmpty { null }, progress, remaining, pace).joinToString(", ")
                    customActions = listOf(
                        CustomAccessibilityAction(nextLabel) { onStep(1); true },
                        CustomAccessibilityAction(previousLabel) { onStep(-1); true },
                    )
                },
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            if (top.isNotEmpty()) Text(top, style = ChronoType.meta, color = DialInk.name, maxLines = 1)
            Text(title, style = ChronoType.name, color = DialInk.ivory, maxLines = 1, overflow = TextOverflow.Ellipsis, textAlign = TextAlign.Center)
            Text(if (reading == 1) remaining else progress, style = ChronoType.rowTimer, color = DialInk.ivory, maxLines = 1)
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                if (shown.met && !shown.pending && !shown.expired) {
                    Icon(painterResource(R.drawable.ic_check), contentDescription = null, tint = DialInk.sage, modifier = Modifier.size(14.dp))
                }
                Text(if (reading == 1) pace else if (shown.met) "$pace · $remaining" else pace, style = ChronoType.meta, color = paceInk, maxLines = 1)
            }
        }
        footer()
    }
}
