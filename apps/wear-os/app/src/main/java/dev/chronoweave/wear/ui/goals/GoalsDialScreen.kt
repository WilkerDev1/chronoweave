package dev.chronoweave.wear.ui.goals

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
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
import dev.chronoweave.wear.ui.components.PerimeterArc
import dev.chronoweave.wear.ui.components.bezelSteps
import dev.chronoweave.wear.ui.theme.ChronoType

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

/**
 * Goals dial: rotate the bezel to cycle through today's / this week's temporal goals. A crisp 4dp progress arc
 * hugs the outer edge (Mineral Sage when met/ahead, Copper otherwise), with tabular `elapsed / target` and a
 * pacing badge (En meta · Adelantado · En curso · Atrasado).
 */
@Composable
fun GoalsDialScreen(state: WearState, now: Long) {
    val goals = dialGoals(state)
    val colors = MaterialTheme.colorScheme
    var index by rememberSaveable { mutableIntStateOf(0) }
    val n = goals.size
    if (index >= n) index = 0

    ScreenScaffold(scrollState = rememberScrollState()) { _ ->
        Box(
            Modifier.fillMaxSize().bezelSteps(enabled = n > 1) { steps -> index = ((index + steps) % n + n) % n },
            contentAlignment = Alignment.Center,
        ) {
            val goal = goals.getOrNull(index)
            if (goal == null) {
                Text(stringResource(R.string.goals_empty), style = ChronoType.name, color = colors.onSurfaceVariant)
                return@Box
            }
            val elapsed = if (goal.id == "_daily") state.todayTotalNow(now) else TimeMath.goalElapsedNow(goal, state.activeTimers, now)
            val pacing = goal.pacing ?: TimeMath.pacing(elapsed, goal.targetMs, TimeMath.periodProgress(goal.period, now))
            val good = pacing == Pacing.MET || pacing == Pacing.AHEAD
            val arcColor = if (good) colors.secondary else colors.primary
            val fraction = TimeMath.fraction(elapsed, goal.targetMs)

            PerimeterArc(fraction = fraction, color = arcColor, trackColor = colors.outlineVariant.copy(alpha = 0.4f))

            // Server goals carry no period yet: show no period label rather than a wrong "Today" on a weekly goal.
            val periodLabel = if (!goal.periodKnown) null
            else stringResource(if (goal.period == GoalPeriod.WEEK) R.string.goal_week else R.string.goal_today)
            val pacingLabel = stringResource(
                when (pacing) {
                    Pacing.MET -> R.string.pacing_met
                    Pacing.AHEAD -> R.string.pacing_ahead
                    Pacing.ON_TRACK -> R.string.pacing_on_track
                    Pacing.BEHIND -> R.string.pacing_behind
                },
            )
            val title = goal.title.ifBlank { stringResource(R.string.goals) }
            val progress = stringResource(R.string.goal_progress, TimeMath.hm(elapsed), TimeMath.hm(goal.targetMs))
            Column(
                modifier = Modifier
                    .padding(horizontal = 28.dp)
                    .semantics(mergeDescendants = true) { contentDescription = listOfNotNull(title, periodLabel, progress, pacingLabel).joinToString(", ") },
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.Center,
            ) {
                if (periodLabel != null) Text(periodLabel, style = ChronoType.meta, color = colors.onSurfaceVariant)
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
        modifier = Modifier.background(bg, RoundedCornerShape(12.dp)).padding(horizontal = 10.dp, vertical = 4.dp),
    )
}
