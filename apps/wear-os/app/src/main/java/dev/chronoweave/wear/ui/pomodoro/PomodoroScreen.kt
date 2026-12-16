package dev.chronoweave.wear.ui.pomodoro

import androidx.compose.animation.Animatable
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.tween
import androidx.compose.foundation.clickable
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
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.wear.compose.material3.ButtonDefaults
import androidx.wear.compose.material3.CompactButton
import androidx.wear.compose.material3.EdgeButton
import androidx.wear.compose.material3.EdgeButtonSize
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
import dev.chronoweave.wear.ui.components.PerimeterArc
import dev.chronoweave.wear.ui.components.activityColor
import dev.chronoweave.wear.ui.components.bezelSteps
import dev.chronoweave.wear.ui.components.rememberChronoHaptics
import dev.chronoweave.wear.ui.goals.CLOCK_GAP_DEG
import dev.chronoweave.wear.ui.theme.ChronoType
import dev.chronoweave.wear.ui.theme.LocalChronoAccent
import dev.chronoweave.wear.ui.theme.LocalChronoOnAccent
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.take

private val PomodoroHeroStyle = ChronoType.elapsedHero.copy(fontSize = 36.sp, lineHeight = 40.sp)

/**
 * Pomodoro companion: a full-round OLED progress ring hugs the bezel edge (accent / Copper Ember during focus,
 * Mineral Sage during a break, Warm Ochre while paused), the centre shows the cycle, a big tabular countdown and the
 * activity. Idle: the bezel rotates between 25 / 45 / 50 min and one tap starts. Ring and countdown are recomputed
 * from the linked timer's segments or the break's due time on the shared 1 s foreground tick — never a timer loop.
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

    // Creative polish ③: when a focus block completes, the ring glides once from Copper Ember to Mineral Sage
    // (#A5D3B7) instead of snapping; other tone changes cross-fade quickly. Read in Draw phase only.
    val ring = remember { Animatable(if (breakReady) accent else ringColor) }
    LaunchedEffect(ringColor) {
        ring.animateTo(
            ringColor,
            tween(durationMillis = if (breakReady) PomodoroA11y.SAGE_TRANSITION_MS else 300, easing = FastOutSlowInEasing),
        )
    }

    ScreenScaffold(
        scrollInfoProvider = FixedScreenScrollInfo,
        edgeButton = {
            when {
                // Always enabled: no favorite selected = an unfiltered block.
                ready -> EdgeButton(
                    onClick = { haptics.confirm(); onStart(activity?.id, preset) },
                    buttonSize = EdgeButtonSize.ExtraSmall,
                    colors = ButtonDefaults.buttonColors(containerColor = accent, contentColor = onAccent),
                ) { Text(stringResource(R.string.pomo_start_preset, preset.focusMin)) }
                breakReady -> EdgeButton(
                    onClick = { haptics.confirm(); onStartBreak() },
                    buttonSize = EdgeButtonSize.ExtraSmall,
                    colors = ButtonDefaults.buttonColors(containerColor = colors.secondary, contentColor = colors.onSecondary),
                ) { Text(takeBreakLabel, maxLines = 1) }
                phase.isBreak -> EdgeButton(
                    onClick = { haptics.confirm(); onSkip() },
                    buttonSize = EdgeButtonSize.ExtraSmall,
                    colors = ButtonDefaults.filledTonalButtonColors(),
                ) { Text(stringResource(R.string.pomo_skip_break)) }
                // Focus: the edge holds the one thumb action, Pause / Resume (Stop sits in the centre, never beside it).
                else -> {
                    val paused = tone == PomodoroTone.PAUSED
                    EdgeButton(
                        onClick = { if (linked == null) haptics.reject() else { haptics.confirm(); onTogglePause() } },
                        enabled = linked != null,
                        buttonSize = EdgeButtonSize.ExtraSmall,
                        colors = ButtonDefaults.buttonColors(
                            containerColor = if (paused) colors.tertiary else accent,
                            contentColor = if (paused) colors.onTertiary else onAccent,
                        ),
                    ) {
                        Icon(painterResource(if (paused) R.drawable.ic_play else R.drawable.ic_pause), contentDescription = null, modifier = Modifier.size(18.dp))
                        Text(stringResource(if (paused) R.string.action_resume else R.string.action_pause), modifier = Modifier.padding(start = 4.dp))
                    }
                }
            }
        },
    ) { _ ->
        Box(
            Modifier
                .fillMaxSize()
                .bezelSteps(enabled = ready && isActivePage, tick = BezelTick.SEGMENT) { steps ->
                    presetIndex = (presetIndex + steps).mod(presets.size)
                },
            contentAlignment = Alignment.Center,
        ) {
            PerimeterArc(
                fractionProvider = {
                    if (ready) 0f
                    else PomodoroEngine.progress(pomo, timers, if (counting) nowState.value else 0L)
                },
                colorProvider = { ring.value },
                trackColor = colors.outlineVariant.copy(alpha = 0.35f),
                stroke = 6.dp,
                topGapDeg = CLOCK_GAP_DEG,
            )
            Column(
                // Clear of the curved TimeText at the top and the ExtraSmall EdgeButton at the bottom; sized so the
                // tallest state (focus: label, countdown, activity, Stop chip) fits a 192dp round (432×432 @ 2.25x).
                modifier = Modifier.padding(horizontal = 26.dp).padding(top = 28.dp, bottom = 50.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.Center,
            ) {
                PomodoroCycleLabel(
                    cycleLabel = cycleLabel,
                    statusAnnouncement = statusAnnouncement,
                    idle = tone == PomodoroTone.IDLE,
                    idleColor = colors.onSurfaceVariant,
                    ringColorProvider = { ring.value },
                )
                val presetDescription = stringResource(R.string.pomo_a11y_preset, preset.focusMin, preset.shortMin)
                val changePresetLabel = stringResource(R.string.pomo_a11y_change_preset)
                val onCyclePreset = remember(presets.size, haptics) {
                    {
                        presetIndex = (presetIndex + 1).mod(presets.size)
                        haptics.segment()
                    }
                }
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
                )
                if (ready) {
                    Text(
                        stringResource(R.string.pomo_preset_breaks, preset.shortMin),
                        style = ChronoType.meta,
                        color = colors.onSurfaceVariant,
                    )
                }
                Spacer(Modifier.height(2.dp))
                run {
                    // Running block: its favorite, else the linked clock (free / project / tag), else «Sin filtro».
                    val unfilteredLabel = stringResource(R.string.unfiltered)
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
                            // H4: idle, tap the activity to pick another favorite for the next block.
                            .clearAndSetSemantics {
                                contentDescription = activityDescription
                                if (canPickActivity) {
                                    role = Role.Button
                                    onClick(label = changeActivityLabel) { activityOffset++; haptics.segment(); true }
                                }
                            }
                            .then(
                                if (canPickActivity) {
                                    Modifier.clickable(onClickLabel = changeActivityLabel, role = Role.Button) {
                                        activityOffset++; haptics.segment()
                                    }
                                } else {
                                    Modifier
                                },
                            ),
                    ) {
                        ActivityMark(rowIcon, running = !ready && tone != PomodoroTone.PAUSED, color = rowColor, size = 16.dp)
                        Text(
                            rowTitle,
                            style = ChronoType.name,
                            color = colors.onSurface,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.padding(start = 4.dp),
                        )
                    }
                }
                when {
                    phase == PomodoroPhase.FOCUS -> {
                        Spacer(Modifier.height(4.dp))
                        CompactButton(
                            onClick = { haptics.stop(); onStop() },
                            icon = { Icon(painterResource(R.drawable.ic_stop), contentDescription = null, modifier = Modifier.size(14.dp)) },
                            label = { Text(stringResource(R.string.action_stop), style = ChronoType.meta, maxLines = 1) },
                            colors = ButtonDefaults.filledTonalButtonColors(),
                        )
                    }
                    breakReady -> {
                        Spacer(Modifier.height(4.dp))
                        CompactButton(
                            onClick = { haptics.confirm(); onSkip() },
                            label = { Text(stringResource(R.string.pomo_skip), style = ChronoType.meta, maxLines = 1) },
                            colors = ButtonDefaults.filledTonalButtonColors(),
                        )
                    }
                    // A break has room to say when the session lives only on the watch (older server / phone pairing).
                    phase.isBreak && pomo?.local == true ->
                        Text(stringResource(R.string.pomo_local), style = ChronoType.meta, color = colors.onSurfaceVariant, maxLines = 1)
                    else -> Unit
                }
            }
        }
    }
}

@Composable
private fun PomodoroCycleLabel(
    cycleLabel: String,
    statusAnnouncement: String,
    idle: Boolean,
    idleColor: Color,
    ringColorProvider: () -> Color,
) {
    Text(
        cycleLabel,
        style = ChronoType.meta,
        color = if (idle) idleColor else ringColorProvider(),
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
) {
    val colors = MaterialTheme.colorScheme
    val remaining = when {
        pomo == null || ready -> preset.focusMs
        counting -> PomodoroEngine.remainingMs(pomo, timers, nowState.value)
        else -> PomodoroEngine.remainingMs(pomo, timers, 0L)
    }
    val countdown = TimeMath.countdown(remaining)
    Text(
        countdown,
        style = PomodoroHeroStyle,
        color = if (paused) colors.tertiary else colors.onSurface,
        textAlign = TextAlign.Center,
        maxLines = 1,
        modifier = Modifier
            // H4: a real, labelled button while idle (tap cycles presets on bezel-less watches; the bezel
            // still rotates them). While counting it is plain text, read only when focused — no live region.
            .then(
                if (ready) {
                    Modifier.clickable(onClickLabel = changePresetLabel, role = Role.Button, onClick = onCyclePreset)
                } else {
                    Modifier
                },
            )
            .semantics {
                contentDescription = if (ready) presetDescription else "$cycleLabel, $countdown"
            },
    )
}
