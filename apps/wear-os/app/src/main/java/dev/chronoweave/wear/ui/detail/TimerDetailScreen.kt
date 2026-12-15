package dev.chronoweave.wear.ui.detail

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.wear.compose.material3.ButtonDefaults
import androidx.wear.compose.material3.CompactButton
import androidx.wear.compose.material3.EdgeButton
import androidx.wear.compose.material3.EdgeButtonSize
import androidx.wear.compose.material3.FilledIconButton
import androidx.wear.compose.material3.Icon
import androidx.wear.compose.material3.IconButtonDefaults
import androidx.wear.compose.material3.MaterialTheme
import androidx.wear.compose.material3.ScreenScaffold
import androidx.wear.compose.material3.Text
import dev.chronoweave.wear.R
import dev.chronoweave.wear.data.TimeMath
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.ui.components.FixedScreenScrollInfo
import dev.chronoweave.wear.ui.components.PerimeterArc
import dev.chronoweave.wear.ui.components.StatusGlyph
import dev.chronoweave.wear.ui.components.activityColor
import dev.chronoweave.wear.ui.components.bezelSteps
import dev.chronoweave.wear.ui.theme.ChronoType

/** One hour of adjustment fills the perimeter arc. */
private const val ARC_FULL_SCALE_MIN = 60f

/**
 * Timer detail + Bezel Time Scrubber (Galaxy Watch 6 Classic signature interaction).
 * "Ajustar" turns the physical bezel into a dial: each detent = ±1 min (or ±5 min after tapping the step chip),
 * a 4dp copper/ochre arc hugs the round edge with the live delta, and one tap on Confirmar commits a single
 * ADJUST action. The EdgeButton otherwise stops ONLY this timer (with Undo on the deck).
 */
@Composable
fun TimerDetailScreen(
    state: WearState,
    timerId: String,
    now: Long,
    onToggle: (String) -> Unit,
    onAdjust: (String, Long) -> Unit,
    onStop: (String) -> Unit,
    onGone: () -> Unit,
) {
    val timer = state.timer(timerId)
    LaunchedEffect(timer == null) { if (timer == null) onGone() }
    if (timer == null) return

    val colors = MaterialTheme.colorScheme
    val haptic = LocalHapticFeedback.current
    var scrubbing by rememberSaveable(timerId) { mutableStateOf(false) }
    var deltaMin by rememberSaveable(timerId) { mutableIntStateOf(0) }
    var stepMin by rememberSaveable(timerId) { mutableIntStateOf(1) }

    val running = timer.isRunning
    val accent = if (running) colors.primary else colors.tertiary
    val elapsedMs = timer.currentElapsedMs(now)
    val minDelta = -(elapsedMs / 60_000L).toInt()
    val previewMs = (elapsedMs + deltaMin * 60_000L).coerceAtLeast(0L)
    val others = state.activeTimers.size - 1

    fun exitScrub() {
        scrubbing = false
        deltaMin = 0
    }

    ScreenScaffold(
        // Not ScrollInfoProvider(rememberScrollState()): that reports lastItemOffset = 0 and hides the EdgeButton.
        scrollInfoProvider = FixedScreenScrollInfo,
        edgeButton = {
            if (scrubbing) {
                EdgeButton(
                    onClick = {
                        if (deltaMin != 0) {
                            haptic.performHapticFeedback(HapticFeedbackType.Confirm)
                            onAdjust(timer.id, deltaMin * 60_000L)
                        }
                        exitScrub()
                    },
                    buttonSize = EdgeButtonSize.Small,
                    colors = ButtonDefaults.buttonColors(containerColor = accent, contentColor = if (running) colors.onPrimary else colors.onTertiary),
                ) { Text(stringResource(R.string.action_confirm)) }
            } else {
                EdgeButton(
                    onClick = {
                        haptic.performHapticFeedback(HapticFeedbackType.LongPress) // distinct stop confirmation
                        onStop(timer.id)
                    },
                    buttonSize = EdgeButtonSize.Small,
                    colors = ButtonDefaults.filledTonalButtonColors(),
                ) {
                    Icon(painterResource(R.drawable.ic_stop), contentDescription = null, modifier = Modifier.size(18.dp))
                    Text(stringResource(R.string.action_stop), modifier = Modifier.padding(start = 4.dp))
                }
            }
        },
    ) { _ ->
        Box(
            Modifier
                .fillMaxSize()
                .bezelSteps(enabled = scrubbing) { steps ->
                    val next = (deltaMin + steps * stepMin).coerceAtLeast(minDelta)
                    if (next == deltaMin) haptic.performHapticFeedback(HapticFeedbackType.Reject) else deltaMin = next
                },
            contentAlignment = Alignment.Center,
        ) {
            if (scrubbing) {
                PerimeterArc(
                    fraction = deltaMin / ARC_FULL_SCALE_MIN,
                    color = accent,
                    trackColor = colors.outlineVariant.copy(alpha = 0.35f),
                )
            }
            Column(
                // Bottom padding keeps the Pause/Adjust row clear of the full-height Stop EdgeButton.
                modifier = Modifier.padding(horizontal = 20.dp).padding(top = 22.dp, bottom = 62.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.Center,
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    StatusGlyph(running, if (running) activityColor(timer.colorHex) else colors.tertiary, Modifier.size(16.dp))
                    Text(
                        timer.title,
                        style = ChronoType.name,
                        color = colors.onSurface,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.padding(start = 4.dp),
                    )
                }
                if (others > 0) {
                    Text(pluralStringResource(R.plurals.other_active, others, others), style = ChronoType.meta, color = colors.onSurfaceVariant)
                }
                Spacer(Modifier.height(2.dp))
                Text(
                    TimeMath.clock(if (scrubbing) previewMs else elapsedMs),
                    style = ChronoType.elapsedHero,
                    color = if (scrubbing) accent else colors.onSurface,
                    textAlign = TextAlign.Center,
                )
                if (scrubbing) {
                    Text(
                        TimeMath.signedMinutes(deltaMin * 60_000L),
                        style = ChronoType.rowTimer,
                        color = accent,
                        modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                    )
                } else {
                    Text(
                        stringResource(if (running) R.string.state_running else R.string.state_paused),
                        style = ChronoType.meta,
                        color = colors.onSurfaceVariant,
                    )
                }
                Spacer(Modifier.height(6.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
                    if (!scrubbing) {
                        val label = stringResource(if (running) R.string.action_pause else R.string.action_resume)
                        FilledIconButton(
                            onClick = {
                                haptic.performHapticFeedback(HapticFeedbackType.Confirm)
                                onToggle(timer.id)
                            },
                            modifier = Modifier.size(48.dp).semantics { contentDescription = label },
                            colors = IconButtonDefaults.filledIconButtonColors(
                                containerColor = accent,
                                contentColor = if (running) colors.onPrimary else colors.onTertiary,
                            ),
                        ) { Icon(painterResource(if (running) R.drawable.ic_pause else R.drawable.ic_play), contentDescription = null) }
                        CompactButton(
                            onClick = { scrubbing = true; deltaMin = 0 },
                            label = { Text(stringResource(R.string.action_adjust), style = ChronoType.meta) },
                            colors = ButtonDefaults.filledTonalButtonColors(),
                        )
                    } else {
                        CompactButton(
                            onClick = { stepMin = if (stepMin == 1) 5 else 1 },
                            label = { Text(stringResource(R.string.step_label, stepMin), style = ChronoType.meta) },
                            colors = ButtonDefaults.buttonColors(containerColor = colors.surfaceContainerHigh, contentColor = accent),
                        )
                        CompactButton(
                            onClick = { exitScrub() },
                            label = { Text(stringResource(R.string.action_cancel), style = ChronoType.meta) },
                            colors = ButtonDefaults.filledTonalButtonColors(),
                        )
                    }
                }
            }
        }
    }
}
