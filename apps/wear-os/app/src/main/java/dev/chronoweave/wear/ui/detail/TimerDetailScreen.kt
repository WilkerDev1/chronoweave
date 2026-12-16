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
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalDensity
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
import androidx.wear.compose.material3.FilledTonalIconButton
import androidx.wear.compose.material3.Icon
import androidx.wear.compose.material3.IconButtonDefaults
import androidx.wear.compose.material3.MaterialTheme
import androidx.wear.compose.material3.ScreenScaffold
import androidx.wear.compose.material3.Text
import dev.chronoweave.wear.R
import dev.chronoweave.wear.data.TimeMath
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.data.WearTimer
import dev.chronoweave.wear.ui.components.FixedScreenScrollInfo
import dev.chronoweave.wear.ui.components.LocalNowState
import dev.chronoweave.wear.ui.components.PerimeterArc
import dev.chronoweave.wear.ui.components.ActivityMark
import dev.chronoweave.wear.ui.components.BezelTick
import dev.chronoweave.wear.ui.components.rememberChronoHaptics
import dev.chronoweave.wear.ui.theme.LocalChronoAccent
import dev.chronoweave.wear.ui.theme.LocalChronoOnAccent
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
    onToggle: (String) -> Unit,
    onAdjust: (String, Long) -> Unit,
    onStop: (String) -> Unit,
    onGone: () -> Unit,
    /** «Marca este momento» (running only); the callback reports whether the bookmark was persisted. */
    onBookmark: (String, (Boolean) -> Unit) -> Unit = { _, _ -> },
    nowState: State<Long> = LocalNowState.current,
) {
    val timer = state.timer(timerId)
    LaunchedEffect(timer == null) { if (timer == null) onGone() }
    if (timer == null) return

    val colors = MaterialTheme.colorScheme
    val haptic = rememberChronoHaptics()
    val brand = LocalChronoAccent.current
    val onBrand = LocalChronoOnAccent.current
    var scrubbing by rememberSaveable(timerId) { mutableStateOf(false) }
    var deltaMin by rememberSaveable(timerId) { mutableIntStateOf(0) }
    var stepMin by rememberSaveable(timerId) { mutableIntStateOf(1) }

    val running = timer.isRunning
    val accent = if (running) brand else colors.tertiary
    val onAccentColor = if (running) onBrand else colors.onTertiary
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
                            haptic.confirm()
                            onAdjust(timer.id, deltaMin * 60_000L)
                        }
                        exitScrub()
                    },
                    buttonSize = EdgeButtonSize.ExtraSmall,
                    colors = ButtonDefaults.buttonColors(containerColor = accent, contentColor = onAccentColor),
                ) { Text(stringResource(R.string.action_confirm)) }
            } else {
                EdgeButton(
                    onClick = {
                        haptic.stop() // distinct, heavier stop confirmation
                        onStop(timer.id)
                    },
                    buttonSize = EdgeButtonSize.ExtraSmall,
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
                // ±1 min detents tick like a watch crown; ±5 min detents land with a coarser segment tick.
                .bezelSteps(enabled = scrubbing, tick = if (stepMin == 1) BezelTick.CLOCK else BezelTick.SEGMENT) { steps ->
                    val elapsedMs = if (running) timer.currentElapsedMs(nowState.value) else timer.accumulatedMs
                    val minDelta = -(elapsedMs / 60_000L).toInt()
                    val next = (deltaMin + steps * stepMin).coerceAtLeast(minDelta)
                    if (next == deltaMin) haptic.reject() else deltaMin = next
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
                // 432×432 Galaxy Watch 6 Classic: top padding clears the curved TimeText, bottom padding clears the
                // ExtraSmall EdgeButton, and the scrubber puts its chips ABOVE the number so ±1/±5 min, Cancel and
                // Confirm can never overlap.
                modifier = Modifier.padding(horizontal = 20.dp).padding(top = 24.dp, bottom = 50.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.Center,
            ) {
                if (scrubbing) {
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                        CompactButton(
                            onClick = { stepMin = if (stepMin == 1) 5 else 1; haptic.segment() },
                            label = { Text(stringResource(R.string.step_label, stepMin), style = ChronoType.meta, maxLines = 1) },
                            colors = ButtonDefaults.buttonColors(containerColor = colors.surfaceContainerHigh, contentColor = accent),
                        )
                        CompactButton(
                            onClick = { exitScrub() },
                            label = { Text(stringResource(R.string.action_cancel), style = ChronoType.meta, maxLines = 1) },
                            colors = ButtonDefaults.filledTonalButtonColors(),
                        )
                    }
                    Spacer(Modifier.height(4.dp))
                    DetailHeroClock(timer = timer, deltaMin = deltaMin, color = accent, nowState = nowState)
                    Text(
                        TimeMath.signedMinutes(deltaMin * 60_000L),
                        style = ChronoType.rowTimer,
                        color = accent,
                        maxLines = 1,
                        modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                    )
                } else {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        ActivityMark(timer.icon, running, if (running) activityColor(timer.colorHex) else colors.tertiary, size = 16.dp)
                        Text(
                            timer.title.ifBlank { stringResource(R.string.free_timer) },
                            style = ChronoType.name,
                            color = colors.onSurface,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.padding(start = 4.dp),
                        )
                    }
                    // One meta line: state, plus the other active clocks when there are any.
                    val stateLabel = stringResource(if (running) R.string.state_running else R.string.state_paused)
                    Text(
                        if (others > 0) "$stateLabel · ${pluralStringResource(R.plurals.other_active, others, others)}" else stateLabel,
                        style = ChronoType.meta,
                        color = colors.onSurfaceVariant,
                        maxLines = 1,
                    )
                    DetailHeroClock(timer = timer, deltaMin = 0, color = colors.onSurface, nowState = nowState)
                    Spacer(Modifier.height(2.dp))
                    // «Marca este momento» shares the action row while running (48dp targets, 4dp gaps); on narrow
                    // rounds or large type it moves to its own line so no target shrinks.
                    val bookmarkLabel = stringResource(R.string.action_bookmark)
                    val roomy = LocalConfiguration.current.screenWidthDp >= 210 && LocalDensity.current.fontScale < 1.3f
                    val bookmarkButton: @Composable () -> Unit = {
                        FilledTonalIconButton(
                            onClick = {
                                onBookmark(timer.id) { saved -> if (saved) haptic.doubleTick() else haptic.reject() }
                            },
                            modifier = Modifier.size(48.dp).semantics { contentDescription = bookmarkLabel },
                        ) { Icon(painterResource(R.drawable.ic_bookmark), contentDescription = null) }
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
                        val label = stringResource(if (running) R.string.action_pause else R.string.action_resume)
                        FilledIconButton(
                            onClick = {
                                haptic.confirm()
                                onToggle(timer.id)
                            },
                            modifier = Modifier.size(48.dp).semantics { contentDescription = label },
                            colors = IconButtonDefaults.filledIconButtonColors(
                                containerColor = accent,
                                contentColor = onAccentColor,
                            ),
                        ) { Icon(painterResource(if (running) R.drawable.ic_pause else R.drawable.ic_play), contentDescription = null) }
                        if (running && roomy) bookmarkButton()
                        CompactButton(
                            onClick = { scrubbing = true; deltaMin = 0; haptic.segment() },
                            label = { Text(stringResource(R.string.action_adjust), style = ChronoType.meta, maxLines = 1) },
                            colors = ButtonDefaults.filledTonalButtonColors(),
                        )
                    }
                    if (running && !roomy) {
                        Spacer(Modifier.height(4.dp))
                        bookmarkButton()
                    }
                }
            }
        }
    }
}

/** Tiny ticking leaf: only this hero clock Text recomposes once per second while [timer] is running. */
@Composable
private fun DetailHeroClock(timer: WearTimer, deltaMin: Int, color: Color, nowState: State<Long>) {
    val elapsedMs = if (timer.isRunning) timer.currentElapsedMs(nowState.value) else timer.accumulatedMs
    val shownMs = if (deltaMin == 0) elapsedMs else (elapsedMs + deltaMin * 60_000L).coerceAtLeast(0L)
    Text(
        TimeMath.clock(shownMs),
        style = ChronoType.elapsedHero,
        color = color,
        textAlign = TextAlign.Center,
        maxLines = 1,
    )
}
