package dev.chronoweave.wear.ui.goals

import androidx.annotation.StringRes
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.State
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.wear.compose.material3.MaterialTheme
import androidx.wear.compose.material3.ScreenScaffold
import androidx.wear.compose.material3.Text
import dev.chronoweave.wear.R
import dev.chronoweave.wear.data.GoalPeriod
import dev.chronoweave.wear.data.Pacing
import dev.chronoweave.wear.data.TimeMath
import dev.chronoweave.wear.data.WearGoalSummary
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.ui.components.BezelTick
import dev.chronoweave.wear.ui.components.LocalNowState
import dev.chronoweave.wear.ui.components.PerimeterArc
import dev.chronoweave.wear.ui.components.bezelSteps
import dev.chronoweave.wear.ui.theme.ChronoShapes
import dev.chronoweave.wear.ui.theme.ChronoType
import dev.chronoweave.wear.ui.theme.LocalChronoAccent

/** Degrees of rim left open at 12 o'clock for the curved system clock (≈ its width on a 192–227dp round). */
const val CLOCK_GAP_DEG = 48f

/** Goals shown on the dial: server goals, or the daily total goal as a synthetic entry. */
fun dialGoals(state: WearState): List<WearGoalSummary> {
    if (state.goals.isNotEmpty()) return state.goals
    val daily = state.dailyGoalMs ?: return emptyList()
    return listOf(
        WearGoalSummary(
            id = "_daily",
            title = "",
            period = GoalPeriod.DAY,
            elapsedMs = state.todayTotalMs,
            targetMs = daily,
            activityIds = emptyList(),
            snapshotAtEpochMs = state.todayTotalAtEpochMs,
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

/**
 * Goals dial: rotate the bezel to cycle through the temporal goals (day, week, month or custom range). A crisp 4dp
 * progress arc hugs the outer edge (Mineral Sage when met/ahead, Copper otherwise), with a period badge, tabular
 * `elapsed / target` and a pacing badge.
 */
@Composable
fun GoalsDialScreen(state: WearState, nowState: State<Long> = LocalNowState.current) {
    val goals = remember(state.goals, state.dailyGoalMs, state.todayTotalMs, state.todayTotalAtEpochMs) { dialGoals(state) }
    val colors = MaterialTheme.colorScheme
    var index by rememberSaveable { mutableIntStateOf(0) }
    val n = goals.size
    if (index >= n) index = 0

    ScreenScaffold(scrollState = rememberScrollState()) { _ ->
        Box(
            // Each goal is a coarse step: segment tick per detent; the ring springs to the new goal's progress.
            Modifier.fillMaxSize().bezelSteps(enabled = n > 1, tick = BezelTick.SEGMENT) { steps -> index = ((index + steps) % n + n) % n },
            contentAlignment = Alignment.Center,
        ) {
            val goal = goals.getOrNull(index)
            if (goal == null) {
                Text(stringResource(R.string.goals_empty), style = ChronoType.name, color = colors.onSurfaceVariant)
                return@Box
            }
            // Bucket to whole minutes: GoalsDial displays h:mm and slow pacing, so it never needs 1-second recompositions.
            val minuteBucket by remember(nowState) { derivedStateOf { nowState.value / 60_000L } }
            val bucketNowMs = minuteBucket * 60_000L
            val elapsed = remember(goal, state, bucketNowMs) {
                if (goal.id == "_daily") state.todayTotalNow(bucketNowMs) else TimeMath.goalElapsedNow(goal, state.activeTimers, bucketNowMs)
            }
            val pacing = remember(goal, elapsed, bucketNowMs) {
                goal.pacing ?: TimeMath.pacing(elapsed, goal.targetMs, TimeMath.periodProgress(goal.period, bucketNowMs))
            }
            val good = pacing == Pacing.MET || pacing == Pacing.AHEAD
            val arcColor = if (good) colors.secondary else LocalChronoAccent.current
            val fraction = TimeMath.fraction(elapsed, goal.targetMs)

            // The ring opens under the curved clock (TimeText) so time and progress never overlap on 432×432.
            PerimeterArc(fraction = fraction, color = arcColor, trackColor = colors.outlineVariant.copy(alpha = 0.4f), topGapDeg = CLOCK_GAP_DEG)

            // No (or an unknown) period from the server: no badge, rather than a wrong "Hoy" on a monthly goal.
            val periodLabel = if (goal.periodKnown) stringResource(goalPeriodLabelRes(goal.period)) else null
            val pacingLabel = stringResource(pacingLabelRes(pacing))
            val title = goal.title.ifBlank { stringResource(R.string.goals) }
            val progress = stringResource(R.string.goal_progress, TimeMath.hm(elapsed), TimeMath.hm(goal.targetMs))
            Column(
                modifier = Modifier
                    .padding(horizontal = 28.dp)
                    .padding(top = 30.dp, bottom = 12.dp) // TimeText clearance: the clock never covers the period badge
                    .semantics(mergeDescendants = true) { contentDescription = listOfNotNull(title, periodLabel, progress, pacingLabel).joinToString(", ") },
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.Center,
            ) {
                if (periodLabel != null) Text(periodLabel, style = ChronoType.meta, color = colors.onSurfaceVariant, maxLines = 1)
                Text(title, style = ChronoType.name, color = colors.onSurface, maxLines = 2, overflow = TextOverflow.Ellipsis, textAlign = TextAlign.Center)
                Spacer(Modifier.height(2.dp))
                Text(progress, style = ChronoType.rowTimer, color = colors.onSurface)
                Spacer(Modifier.height(6.dp))
                PacingBadge(pacingLabel, pacing)
                if (n > 1) {
                    Spacer(Modifier.height(4.dp))
                    Text(stringResource(R.string.goal_position, index + 1, n), style = ChronoType.meta, color = colors.onSurfaceVariant)
                }
            }
        }
    }
}

@Composable
private fun PacingBadge(label: String, pacing: Pacing) {
    val c = MaterialTheme.colorScheme
    val (bg: Color, fg: Color) = when (pacing) {
        Pacing.MET, Pacing.AHEAD -> c.secondaryContainer to c.onSecondaryContainer
        Pacing.ON_TRACK -> c.primaryContainer to c.onPrimaryContainer
        Pacing.BEHIND -> c.tertiaryContainer to c.onTertiaryContainer
    }
    Text(
        label,
        style = ChronoType.meta,
        color = fg,
        maxLines = 1,
        modifier = Modifier.background(bg, ChronoShapes.chip).padding(horizontal = 10.dp, vertical = 4.dp),
    )
}
