package dev.chronoweave.wear.ui.detail

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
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
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.wear.compose.material3.Button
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
import androidx.wear.compose.material3.TimeText
import dev.chronoweave.wear.R
import dev.chronoweave.wear.data.TimeMath
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.data.WearTimer
import dev.chronoweave.wear.ui.components.FixedScreenScrollInfo
import dev.chronoweave.wear.ui.components.LocalNowState
import dev.chronoweave.wear.ui.components.PerimeterArc
import dev.chronoweave.wear.ui.components.ActivityMark
import dev.chronoweave.wear.ui.components.InstrumentTimeText
import dev.chronoweave.wear.ui.components.LocalAmbient
import dev.chronoweave.wear.ui.components.rememberChronoHaptics
import dev.chronoweave.wear.ui.components.verticalSteps
import dev.chronoweave.wear.ui.theme.LocalChronoAccent
import dev.chronoweave.wear.ui.theme.LocalChronoOnAccent
import dev.chronoweave.wear.ui.components.activityColor
import dev.chronoweave.wear.ui.components.bezelSteps
import dev.chronoweave.wear.ui.theme.ChronoShapes
import dev.chronoweave.wear.ui.theme.ChronoType

/** One hour of adjustment fills the perimeter arc. */
private const val ARC_FULL_SCALE_MIN = 60f

/**
 * Detail of one clock. The EdgeButton stops ONLY this timer (with Undo on the deck), away from Pause.
 *
 * - «Empecé hace…»: the time is the pill that opens the editor ([startAdjusting] opens it from the Deck's rewind
 *   control). Each detent is ±1 min (±5 after tapping the step chip), one tick of the ring lights up per minute in the
 *   direction of the change, [−] and [+] do the same by touch, and Confirmar commits a single ADJUST. Leaving discards.
 * - A vertical swipe (or the bezel, while the editor is closed) reveals [ClassifyDoor]: project, tags, title and note
 *   of this same entry.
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
    startAdjusting: Boolean = false,
    onClassify: (String, ClassifyDoor) -> Unit = { _, _ -> },
    nowState: State<Long> = LocalNowState.current,
) {
    // The detail stays on its clock when the server gives it its final id.
    var clientRef by rememberSaveable(timerId) { mutableStateOf<String?>(null) }
    val timer = state.timer(timerId, clientRef)
    LaunchedEffect(timer?.clientRef) { timer?.clientRef?.let { clientRef = it } }
    LaunchedEffect(timer == null) { if (timer == null) onGone() }
    if (timer == null) return

    val colors = MaterialTheme.colorScheme
    val haptic = rememberChronoHaptics()
    val brand = LocalChronoAccent.current
    val onBrand = LocalChronoOnAccent.current
    var scrubbing by rememberSaveable(timerId) { mutableStateOf(startAdjusting) }
    /** 0 = the clock; 1..4 = the [ClassifyDoor]s below it. */
    var door by rememberSaveable(timerId) { mutableIntStateOf(0) }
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

    // Shared by the bezel, the swipe and the [−] / [+] buttons. A bound rejects once, not on every further detent.
    val bound = remember { booleanArrayOf(false) }
    fun step(steps: Int) {
        val elapsedMs = if (running) timer.currentElapsedMs(nowState.value) else timer.accumulatedMs
        val next = TimeMath.stepAdjust(deltaMin, steps * stepMin, elapsedMs)
        if (next == deltaMin) {
            if (!bound[0]) haptic.reject()
            bound[0] = true
            return
        }
        bound[0] = false
        // ±1 min ticks like a watch crown; ±5 min lands with a coarser segment tick.
        if (stepMin == 1) haptic.tick() else haptic.segment()
        deltaMin = next
    }

    val turn: (Int) -> Unit = { steps ->
        if (scrubbing) {
            step(steps)
        } else {
            val next = ClassifyDoor.step(door, steps)
            if (next == null) {
                if (!bound[0]) haptic.reject()
                bound[0] = true
            } else {
                bound[0] = false
                haptic.segment()
                door = next
            }
        }
    }
    val shownDoor = if (scrubbing) null else ClassifyDoor.at(door)

    ScreenScaffold(
        // Not ScrollInfoProvider(rememberScrollState()): that reports lastItemOffset = 0 and hides the EdgeButton.
        scrollInfoProvider = FixedScreenScrollInfo,
        // The editor closes the ring at 12, so the system clock folds inside it.
        timeText = { if (scrubbing) InstrumentTimeText(13.dp) else if (!LocalAmbient.current.isAmbient) TimeText() },
        edgeButton = {
            if (shownDoor != null) {
                EdgeButton(
                    onClick = { haptic.segment(); onClassify(timer.id, shownDoor) },
                    buttonSize = EdgeButtonSize.ExtraSmall,
                    colors = ButtonDefaults.filledTonalButtonColors(),
                ) { Text(stringResource(R.string.action_open), style = ChronoType.edge, maxLines = 1) }
            } else if (scrubbing) {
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
                ) { Text(stringResource(if (deltaMin == 0) R.string.action_cancel else R.string.action_confirm), style = ChronoType.edge, maxLines = 1) }
            } else {
                EdgeButton(
                    onClick = {
                        haptic.stop() // distinct, heavier stop confirmation
                        onStop(timer.id)
                    },
                    buttonSize = EdgeButtonSize.ExtraSmall,
                    colors = ButtonDefaults.filledTonalButtonColors(),
                ) {
                    Icon(painterResource(R.drawable.ic_stop), contentDescription = null, modifier = Modifier.size(16.dp))
                    Text(stringResource(R.string.action_stop), style = ChronoType.edge, maxLines = 1, modifier = Modifier.padding(start = 2.dp))
                }
            }
        },
    ) { _ ->
        Box(
            Modifier
                .fillMaxSize()
                .verticalSteps(onStep = turn)
                .bezelSteps(haptics = false, onStep = turn),
            contentAlignment = Alignment.Center,
        ) {
            if (scrubbing) {
                PerimeterArc(
                    fraction = deltaMin / ARC_FULL_SCALE_MIN,
                    color = accent,
                    trackColor = colors.outlineVariant,
                )
            }
            if (shownDoor != null) {
                ClassifyFace(shownDoor, state, timer, onStep = turn) { haptic.segment(); onClassify(timer.id, shownDoor) }
                return@Box
            }
            Column(
                // 432×432 Galaxy Watch 6 Classic: top padding clears the curved TimeText, bottom padding clears the
                // ExtraSmall EdgeButton and keeps Pause / Resume away from Stop; both modes fit the 118dp left between them on a 192dp round.
                modifier = Modifier.padding(horizontal = 14.dp).padding(top = if (scrubbing) 28.dp else 20.dp, bottom = if (scrubbing) 48.dp else 54.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.Center,
            ) {
                if (scrubbing) {
                    CompactButton(
                        onClick = { stepMin = if (stepMin == 1) 5 else 1; bound[0] = false; haptic.segment() },
                        label = { Text(stringResource(R.string.step_label, stepMin), style = ChronoType.meta, maxLines = 1) },
                        colors = ButtonDefaults.buttonColors(containerColor = colors.surfaceContainerHigh, contentColor = accent),
                    )
                    // With pauses in between, the figure is worked time and not how long ago it began.
                    Text(
                        stringResource(if (timer.hadPauses) R.string.detail_worked_time else R.string.started_ago),
                        style = ChronoType.meta,
                        color = colors.onSurfaceVariant,
                        maxLines = 1,
                    )
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(2.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        StepButton(R.drawable.ic_remove, stringResource(R.string.a11y_subtract_minutes, stepMin), accent) { step(-1) }
                        Column(
                            modifier = Modifier.widthIn(min = 64.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                        ) {
                            Text(
                                TimeMath.signedMinutes(deltaMin * 60_000L),
                                style = ScrubDeltaStyle,
                                color = accent,
                                maxLines = 1,
                                modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                            )
                            DetailClock(timer = timer, deltaMin = deltaMin, style = ScrubResultStyle, color = colors.onSurface, nowState = nowState)
                        }
                        StepButton(R.drawable.ic_add, stringResource(R.string.a11y_add_minutes, stepMin), accent) { step(1) }
                    }
                } else {
                    val stateLabel = stringResource(if (running) R.string.state_running else R.string.state_paused)
                    val roomy = LocalConfiguration.current.screenWidthDp >= 210 && LocalDensity.current.fontScale < 1.3f
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        // The chord under the clock is short: long titles end in an ellipsis, never under the bezel.
                        // Touching the name is the other way into project, tags, title and note.
                        modifier = Modifier
                            .clickable(
                                onClickLabel = stringResource(R.string.classify_open), role = Role.Button,
                                interactionSource = null, indication = null,
                            ) { door = 1; haptic.segment() }
                            .padding(horizontal = if (roomy) 12.dp else 22.dp)
                            .semantics(mergeDescendants = true) { stateDescription = stateLabel },
                    ) {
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
                    // One meta line where it fits: state, plus the other active clocks when there are any. Small rounds
                    // say it with the mark, the clock ink and the Pause / Resume icon.
                    if (roomy) {
                        Text(
                            if (others > 0) "$stateLabel · ${pluralStringResource(R.plurals.other_active, others, others)}" else stateLabel,
                            style = ChronoType.meta,
                            color = colors.onSurfaceVariant,
                            maxLines = 1,
                        )
                    }
                    // The time is the pill that opens the scrubber.
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier
                            .heightIn(min = 48.dp)
                            .clickable(
                                onClickLabel = stringResource(R.string.action_adjust),
                                role = Role.Button,
                                interactionSource = null,
                                indication = null,
                            ) { scrubbing = true; deltaMin = 0; bound[0] = false; haptic.segment() }
                            .padding(vertical = 4.dp)
                            .background(colors.surfaceContainer, ChronoShapes.pill)
                            .padding(start = 16.dp, end = 12.dp),
                    ) {
                        DetailClock(
                            timer = timer,
                            deltaMin = 0,
                            style = ChronoType.elapsedHero,
                            color = if (running) colors.onSurface else colors.tertiary,
                            nowState = nowState,
                        )
                        Icon(painterResource(R.drawable.ic_adjust), contentDescription = null, tint = accent, modifier = Modifier.size(18.dp))
                    }
                    Spacer(Modifier.height(4.dp))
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
                        if (running) {
                            BookmarkPill {
                                onBookmark(timer.id) { saved -> if (saved) haptic.doubleTick() else haptic.reject() }
                            }
                        }
                    }
                }
            }
        }
    }
}

private val ScrubDeltaStyle = ChronoType.elapsedHero.copy(fontSize = 24.sp, lineHeight = 28.sp)
private val ScrubResultStyle = ChronoType.meta.copy(fontSize = 14.sp, lineHeight = 18.sp)
private val BookmarkStyle = ChronoType.meta.copy(fontSize = 13.sp, lineHeight = 15.sp, fontWeight = FontWeight.SemiBold)

/** Mineral Sage ink of «Marca este momento», 8.4:1 on the pill. */
private val OnSagePill = Color(0xFF003824)

/** [−] / [+]: one step by touch, the same as one bezel detent. */
@Composable
private fun StepButton(icon: Int, label: String, tint: Color, onClick: () -> Unit) {
    FilledTonalIconButton(
        onClick = onClick,
        modifier = Modifier.size(48.dp).semantics { contentDescription = label },
        colors = IconButtonDefaults.filledTonalIconButtonColors(
            containerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
            contentColor = tint,
        ),
    ) { Icon(painterResource(icon), contentDescription = null) }
}

/** «Marca este momento»: a 48dp sage pill with its whole label, on two lines so it fits beside Pause. */
@Composable
private fun BookmarkPill(onClick: () -> Unit) {
    Button(
        onClick = onClick,
        modifier = Modifier.height(48.dp).widthIn(max = 124.dp),
        shape = ChronoShapes.pill,
        colors = ButtonDefaults.buttonColors(
            containerColor = MaterialTheme.colorScheme.secondary,
            contentColor = OnSagePill,
            iconColor = OnSagePill,
        ),
        contentPadding = PaddingValues(horizontal = 10.dp),
        icon = { Icon(painterResource(R.drawable.ic_bookmark), contentDescription = null, modifier = Modifier.size(16.dp)) },
        label = { Text(stringResource(R.string.action_bookmark), style = BookmarkStyle, maxLines = 2, overflow = TextOverflow.Ellipsis) },
    )
}

/** Tiny ticking leaf: only this clock Text recomposes once per second while [timer] is running. */
@Composable
private fun DetailClock(timer: WearTimer, deltaMin: Int, style: TextStyle, color: Color, nowState: State<Long>) {
    val elapsedMs = if (timer.isRunning) timer.currentElapsedMs(nowState.value) else timer.accumulatedMs
    val shownMs = if (deltaMin == 0) elapsedMs else (elapsedMs + deltaMin * 60_000L).coerceAtLeast(0L)
    Text(
        TimeMath.clock(shownMs),
        style = style,
        color = color,
        textAlign = TextAlign.Center,
        maxLines = 1,
    )
}
