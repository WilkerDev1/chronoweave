package dev.chronoweave.wear.ui.pomodoro

import androidx.compose.animation.Animatable
import androidx.compose.animation.core.Animatable as FloatAnimatable
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.tween
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import kotlinx.coroutines.delay
import dev.chronoweave.wear.ui.theme.LocalReducedMotion
import dev.chronoweave.wear.ui.components.verticalSteps
import dev.chronoweave.wear.ui.components.WatchDial
import dev.chronoweave.wear.ui.components.MandoForm
import dev.chronoweave.wear.ui.components.InstrumentTimeText
import dev.chronoweave.wear.ui.components.DialMando
import dev.chronoweave.wear.ui.components.DialInk
import dev.chronoweave.wear.ui.components.ChronoHaptics
import androidx.compose.ui.unit.Dp
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.offset
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.wear.compose.material3.Icon
import androidx.wear.compose.material3.MaterialTheme
import androidx.wear.compose.material3.ScreenScaffold
import androidx.wear.compose.material3.Text
import dev.chronoweave.wear.R
import dev.chronoweave.wear.data.ExpressStart
import dev.chronoweave.wear.data.PomodoroEngine
import dev.chronoweave.wear.data.PomodoroPhase
import dev.chronoweave.wear.data.PomodoroPreset
import dev.chronoweave.wear.data.PomodoroTone
import dev.chronoweave.wear.data.TimeMath
import dev.chronoweave.wear.data.WearPomodoro
import dev.chronoweave.wear.data.WearQuickActivity
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.data.WearTimer
import dev.chronoweave.wear.ui.components.ActivityMark
import dev.chronoweave.wear.ui.components.BezelTick
import dev.chronoweave.wear.ui.components.FixedScreenScrollInfo
import dev.chronoweave.wear.ui.components.LocalNowState
import dev.chronoweave.wear.ui.components.activityColor
import dev.chronoweave.wear.ui.components.bezelSteps
import dev.chronoweave.wear.ui.components.rememberChronoHaptics
import dev.chronoweave.wear.ui.theme.ChronoType
import dev.chronoweave.wear.ui.theme.LocalChronoAccent
import dev.chronoweave.wear.ui.theme.LocalChronoOnAccent
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.take

private val PomodoroHeroStyle = ChronoType.elapsedHero.copy(fontSize = 36.sp, lineHeight = 40.sp)

/**
 * Page 1, the horological Pomodoro: the whole crown lights up with the preset and unwinds to 12 with the time left
 * (accent / Copper Ember during focus, Mineral Sage during a break, Warm Ochre while paused). The centre shows the
 * cycle, a tabular countdown and the activity; one control rests at 6. Idle, the bezel walks 25 / 45 / 50 min.
 * PomodoroController keeps every rule of the cycle, the linked clock and the alarm: crown and digits are recomputed
 * from the clock's segments or the break's due time on the shared 1 s foreground tick, never from a timer loop.
 */
@Composable
fun PomodoroScreen(
    state: WearState,
    isActivePage: Boolean = true,
    /** [activityId] null = unfiltered block («Sin filtro»: no favorite, no project). */
    onStart: (activityId: String?, preset: PomodoroPreset) -> Unit,
    onTogglePause: () -> Unit,
    onStartBreak: () -> Unit,
    onSkip: () -> Unit,
    onStop: () -> Unit,
    onCheckDue: () -> Unit,
    onRefresh: () -> Unit,
    /** «Reiniciar»: back to block 1 and the preset; whatever was recorded stays. */
    onReset: () -> Unit = {},
    nowState: State<Long> = LocalNowState.current,
) {
    val colors = MaterialTheme.colorScheme
    val accent = LocalChronoAccent.current
    val onAccent = LocalChronoOnAccent.current
    val haptics = rememberChronoHaptics()
    val presets = PomodoroEngine.PRESETS
    var presetIndex by rememberSaveable { mutableIntStateOf(0) }
    var activityOffset by rememberSaveable { mutableIntStateOf(0) }
    var refreshed by rememberSaveable { mutableStateOf(false) }
    LaunchedEffect(isActivePage) { if (isActivePage && !refreshed) { refreshed = true; onRefresh() } }

    val pomo = state.pomodoro
    val timers = state.activeTimers
    val phase = pomo?.phase ?: PomodoroPhase.IDLE
    val breakReady = pomo?.isBreakReady == true
    val ready = pomo == null || (phase == PomodoroPhase.IDLE && !breakReady)
    val preset = presets[presetIndex.coerceIn(0, presets.lastIndex)]

    val favorites = state.quickActivities
    // Idle, the activity row cycles «Sin filtro» (null: unfiltered block) then every favorite. With no favorites the
    // block is simply unfiltered — Start is never blocked by a missing favorite.
    val activityOptions: List<WearQuickActivity?> = remember(favorites) { listOf<WearQuickActivity?>(null) + favorites }
    val baseActivity = remember(state.pomodoro?.activityId, state.selectedTimerId, timers, favorites) {
        ExpressStart.pomodoroActivity(state)
    }
    val activity: WearQuickActivity? = if (ready) {
        val i = activityOptions.indexOf(baseActivity).coerceAtLeast(0)
        activityOptions[(i + activityOffset).mod(activityOptions.size)]
    } else {
        pomo?.activityId?.let { id -> favorites.firstOrNull { it.id == id } }
    }
    val linked = remember(pomo?.entryId, timers) { pomo?.let { PomodoroEngine.linkedTimer(it, timers) } }

    val tone = if (ready) PomodoroTone.IDLE else PomodoroEngine.tone(pomo, timers)
    val ringColor: Color = when (tone) {
        PomodoroTone.FOCUS -> accent
        PomodoroTone.BREAK -> colors.secondary
        PomodoroTone.PAUSED -> colors.tertiary
        PomodoroTone.IDLE -> accent
    }

    // A counting phase reached zero while visible: let the controller complete it (pulse + next state) once.
    // Driven via snapshotFlow so PomodoroScreen itself never recomposes on the 1-second tick.
    val counting = pomo != null && (phase == PomodoroPhase.FOCUS || phase.isBreak) && tone != PomodoroTone.PAUSED
    LaunchedEffect(counting, pomo, timers, nowState) {
        if (!counting) return@LaunchedEffect
        snapshotFlow { PomodoroEngine.remainingMs(pomo, timers, nowState.value) == 0L }
            .filter { it }
            .take(1)
            .collect { onCheckDue() }
    }

    val cycleBlock = pomo?.let { PomodoroEngine.displayBlock(it) } ?: 1
    val cycles = pomo?.cyclesPerLongBreak ?: PomodoroEngine.DEFAULT_CYCLES
    val phaseLabel = stringResource(
        when {
            breakReady -> R.string.pomo_block_done
            phase == PomodoroPhase.FOCUS -> R.string.pomo_focus
            phase == PomodoroPhase.SHORT_BREAK -> R.string.pomo_short_break
            phase == PomodoroPhase.LONG_BREAK -> R.string.pomo_long_break
            else -> R.string.pomo_ready
        },
    )
    val cycleLabel = stringResource(R.string.pomo_cycle, phaseLabel, cycleBlock, cycles)
    val nextBreakMin = PomodoroEngine.nextBreakMinutes(pomo, preset)
    val takeBreakLabel = stringResource(R.string.pomo_take_break, nextBreakMin)

    // H2: the only TalkBack live region is this discrete status (phase / block / paused / done) — it changes on
    // transitions, never on the per-second tick, so TalkBack never reads the countdown every second.
    val statusAnnouncement = PomodoroA11y.status(
        cycleLabel = cycleLabel,
        paused = tone == PomodoroTone.PAUSED,
        pausedLabel = stringResource(R.string.state_paused),
        breakReady = breakReady,
        breakActionLabel = takeBreakLabel,
    )

    // Completing a focus block shifts the ink from copper to sage in 200 ms; every other change is as short.
    // Read in the Draw phase only.
    val reduced = LocalReducedMotion.current
    val ring = remember { Animatable(if (breakReady) accent else ringColor) }
    LaunchedEffect(ringColor) {
        if (reduced) ring.snapTo(ringColor) else ring.animateTo(ringColor, tween(PomodoroA11y.SAGE_TRANSITION_MS, easing = FastOutSlowInEasing))
    }

    // Entering a phase, the tip breathes once (draw phase only) and then stays still between seconds.
    val breath = remember { FloatAnimatable(1f) }
    val phaseKey = if (ready || breakReady) null else "$phase:${pomo?.blockId ?: pomo?.dueAtEpochMs}"
    LaunchedEffect(phaseKey, isActivePage) {
        breath.snapTo(1f)
        if (phaseKey == null || !isActivePage || reduced) return@LaunchedEffect
        breath.animateTo(PomodoroA11y.TIP_BREATH_SCALE, tween(PomodoroA11y.TIP_BREATH_MS / 2, easing = FastOutSlowInEasing))
        breath.animateTo(1f, tween(PomodoroA11y.TIP_BREATH_MS / 2, easing = FastOutSlowInEasing))
    }
    val canReset = PomodoroA11y.canReset(pomo?.isActive == true, pomo?.cycleIndex ?: 1)
    val unit = (LocalConfiguration.current.screenWidthDp / 192f).dp

    val presetDescription = stringResource(R.string.pomo_a11y_preset, preset.focusMin, preset.shortMin)
    val changePresetLabel = stringResource(R.string.pomo_a11y_change_preset)
    val onCyclePreset = remember(presets.size, haptics) {
        {
            presetIndex = (presetIndex + 1).mod(presets.size)
            haptics.segment()
        }
    }

    ScreenScaffold(
        scrollInfoProvider = FixedScreenScrollInfo,
        timeText = { InstrumentTimeText(unit * 9) },
    ) { _ ->
        Box(
            Modifier
                .fillMaxSize()
                .verticalSteps(enabled = ready && isActivePage) { steps ->
                    presetIndex = (presetIndex + steps).mod(presets.size)
                    haptics.segment()
                }
                .bezelSteps(enabled = ready && isActivePage, tick = BezelTick.SEGMENT) { steps ->
                    presetIndex = (presetIndex + steps).mod(presets.size)
                },
            contentAlignment = Alignment.Center,
        ) {
            PomodoroCrown(
                fractionProvider = {
                    // The lit crown is the time left: whole when a block or break is on offer, unwinding back to 12.
                    if (ready || breakReady) 1f
                    else 1f - PomodoroEngine.progress(pomo, timers, if (counting) nowState.value else 0L)
                },
                colorProvider = { ring.value },
                tipScaleProvider = { breath.value },
            )
            CycleZone(
                label = cycleLabel,
                statusAnnouncement = statusAnnouncement,
                color = if (tone == PomodoroTone.IDLE) DialInk.name else ringColor,
                canReset = canReset,
                unit = unit,
                onReset = { haptics.stop(); onReset() },
                haptics = haptics,
            )
            PomodoroCountdownText(
                pomo = pomo,
                timers = timers,
                preset = preset,
                ready = ready,
                counting = counting,
                paused = tone == PomodoroTone.PAUSED,
                cycleLabel = cycleLabel,
                presetDescription = presetDescription,
                changePresetLabel = changePresetLabel,
                onCyclePreset = onCyclePreset,
                nowState = nowState,
                modifier = Modifier.offset(y = unit * -25),
            )

            // Running block: its favorite, else the linked clock (free / project / tag), else «Sin filtro».
            val unfilteredLabel = stringResource(R.string.free_timer)
            val rowTitle = activity?.title ?: linked?.takeIf { !ready }?.title?.ifBlank { null } ?: unfilteredLabel
            val rowIcon = if (activity != null) activity.icon else linked?.takeIf { !ready }?.icon
            val rowColor = when {
                activity != null -> activityColor(activity.colorHex)
                !ready && linked != null -> activityColor(linked.colorHex)
                else -> accent
            }
            val canPickActivity = ready && activityOptions.size > 1
            val activityDescription = stringResource(R.string.pomo_a11y_activity, rowTitle)
            val changeActivityLabel = stringResource(R.string.pomo_a11y_change_activity)
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier
                    .offset(y = unit * 2)
                    .widthIn(max = unit * 124)
                    // H4: idle, tap the activity to pick another favorite for the next block.
                    .then(
                        if (canPickActivity) {
                            Modifier.clickable(
                                interactionSource = null, indication = null,
                                onClickLabel = changeActivityLabel, role = Role.Button,
                            ) { activityOffset++; haptics.segment() }
                        } else {
                            Modifier
                        },
                    )
                    .semantics(mergeDescendants = true) { contentDescription = activityDescription }
                    .padding(vertical = 4.dp),
            ) {
                ActivityMark(rowIcon, running = !ready && tone != PomodoroTone.PAUSED, color = rowColor, size = 14.dp)
                Text(
                    rowTitle,
                    style = ChronoType.name,
                    color = DialInk.name,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(start = 4.dp).clearAndSetSemantics {},
                )
            }
            val hint = when {
                ready -> stringResource(R.string.pomo_preset_breaks, preset.shortMin)
                breakReady -> takeBreakLabel
                pomo?.local == true && phase.isBreak -> stringResource(R.string.pomo_local)
                else -> null
            }
            if (hint != null) {
                Text(
                    hint,
                    style = ChronoType.meta,
                    color = if (breakReady) DialInk.sage else DialInk.name,
                    maxLines = 1,
                    modifier = Modifier.offset(y = unit * 18).clearAndSetSemantics {},
                )
            }

            // The one thumb action rests at 6, inside the closed crown; its lesser companion on the same arc.
            val south = Modifier.offset(y = unit * 50)
            when {
                ready -> DialMando(
                    icon = R.drawable.ic_play,
                    label = stringResource(R.string.pomo_start_preset, preset.focusMin),
                    container = accent,
                    content = onAccent,
                    // Always enabled: no favorite selected = an unfiltered block.
                    onClick = { haptics.confirm(); onStart(activity?.id, preset) },
                    modifier = south,
                )
                breakReady -> {
                    DialMando(
                        icon = R.drawable.ic_play,
                        label = takeBreakLabel,
                        container = DialInk.sage,
                        content = DialInk.onSage,
                        onClick = { haptics.confirm(); onStartBreak() },
                        modifier = south,
                    )
                    DialMando(
                        icon = R.drawable.ic_skip,
                        label = stringResource(R.string.pomo_skip),
                        container = colors.surfaceContainerHigh,
                        content = DialInk.name,
                        onClick = { haptics.confirm(); onSkip() },
                        modifier = Modifier.offset(x = unit * 52, y = unit * 31),
                        iconSize = 22.dp,
                    )
                }
                phase.isBreak -> DialMando(
                    icon = R.drawable.ic_skip,
                    label = stringResource(R.string.pomo_skip_break),
                    container = colors.secondaryContainer,
                    content = DialInk.sage,
                    onClick = { haptics.confirm(); onSkip() },
                    modifier = south,
                )
                else -> {
                    val paused = tone == PomodoroTone.PAUSED
                    DialMando(
                        icon = if (paused) R.drawable.ic_play else R.drawable.ic_pause,
                        label = stringResource(if (paused) R.string.action_resume else R.string.action_pause),
                        container = if (paused) DialInk.ochre else accent,
                        content = if (paused) DialInk.onOchre else onAccent,
                        onClick = { if (linked == null) haptics.reject() else { haptics.confirm(); onTogglePause() } },
                        modifier = south,
                        form = if (paused) MandoForm.PAUSED else MandoForm.RUNNING,
                    )
                    DialMando(
                        icon = R.drawable.ic_stop,
                        label = stringResource(R.string.action_stop),
                        container = colors.surfaceContainerHigh,
                        content = DialInk.name,
                        onClick = { haptics.stop(); onStop() },
                        modifier = Modifier.offset(x = unit * -52, y = unit * 31),
                        iconSize = 20.dp,
                    )
                }
            }
        }
    }
}

/** The closed crown of the countdown, driven only from the draw phase. */
@Composable
private fun PomodoroCrown(fractionProvider: () -> Float, colorProvider: () -> Color, tipScaleProvider: () -> Float) {
    WatchDial(
        position = { PomodoroA11y.crownPosition(fractionProvider()) },
        ink = colorProvider,
        tipScale = tipScaleProvider,
    )
}

/**
 * Phase and block, and the way back to block 1: a first tap asks «¿Reiniciar?», a second one within 3 s does it, so
 * a brush of the sleeve never drops a running block. What was already recorded stays.
 */
@Composable
private fun CycleZone(
    label: String,
    statusAnnouncement: String,
    color: Color,
    canReset: Boolean,
    unit: Dp,
    onReset: () -> Unit,
    haptics: ChronoHaptics,
) {
    var asking by remember { mutableStateOf(false) }
    LaunchedEffect(asking, canReset) {
        if (!canReset) asking = false
        if (asking) {
            delay(3_000)
            asking = false
        }
    }
    val resetLabel = stringResource(R.string.pomo_reset)
    Box(
        Modifier
            .offset(y = unit * -51)
            .size(width = unit * 116, height = 48.dp)
            .then(
                if (canReset) {
                    Modifier.clickable(interactionSource = null, indication = null, onClickLabel = resetLabel, role = Role.Button) {
                        if (asking) { asking = false; onReset() } else { asking = true; haptics.segment() }
                    }
                } else {
                    Modifier
                },
            ),
        contentAlignment = Alignment.Center,
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            PomodoroCycleLabel(
                cycleLabel = if (asking) stringResource(R.string.pomo_reset_confirm) else label,
                statusAnnouncement = if (asking) stringResource(R.string.pomo_reset_confirm) else statusAnnouncement,
                color = if (asking) DialInk.ochre else color,
            )
            if (canReset && !asking) {
                Icon(painterResource(R.drawable.ic_rewind), contentDescription = null, tint = DialInk.name, modifier = Modifier.padding(start = 4.dp).size(12.dp))
            }
        }
    }
}

@Composable
private fun PomodoroCycleLabel(
    cycleLabel: String,
    statusAnnouncement: String,
    color: Color,
) {
    Text(
        cycleLabel,
        style = ChronoType.meta,
        color = color,
        maxLines = 1,
        modifier = Modifier.semantics {
            liveRegion = LiveRegionMode.Polite
            contentDescription = statusAnnouncement
        },
    )
}

/** Tiny ticking leaf: only this Text recomposes once per second while Pomodoro is counting down. */
@Composable
private fun PomodoroCountdownText(
    pomo: WearPomodoro?,
    timers: List<WearTimer>,
    preset: PomodoroPreset,
    ready: Boolean,
    counting: Boolean,
    paused: Boolean,
    cycleLabel: String,
    presetDescription: String,
    changePresetLabel: String,
    onCyclePreset: () -> Unit,
    nowState: State<Long>,
    modifier: Modifier = Modifier,
) {
    val remaining = when {
        pomo == null || ready -> preset.focusMs
        counting -> PomodoroEngine.remainingMs(pomo, timers, nowState.value)
        else -> PomodoroEngine.remainingMs(pomo, timers, 0L)
    }
    val countdown = TimeMath.countdown(remaining)
    Text(
        countdown,
        style = PomodoroHeroStyle,
        color = if (paused) DialInk.ochre else DialInk.ivory,
        textAlign = TextAlign.Center,
        maxLines = 1,
        modifier = modifier
            // H4: a real, labelled button while idle (tap cycles presets on bezel-less watches; the bezel
            // still rotates them). While counting it is plain text, read only when focused — no live region.
            .then(
                if (ready) {
                    Modifier
                        .clickable(interactionSource = null, indication = null, onClickLabel = changePresetLabel, role = Role.Button, onClick = onCyclePreset)
                        .padding(horizontal = 12.dp, vertical = 4.dp)
                } else {
                    Modifier
                },
            )
            .semantics {
                contentDescription = if (ready) presetDescription else "$cycleLabel, $countdown"
            },
    )
}
