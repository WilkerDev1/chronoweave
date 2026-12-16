package dev.chronoweave.wear.ui.deck

import android.os.SystemClock
import android.text.format.DateFormat
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.rotary.onPreRotaryScrollEvent
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.wear.compose.foundation.lazy.TransformingLazyColumn
import androidx.wear.compose.foundation.lazy.items
import androidx.wear.compose.foundation.lazy.rememberTransformingLazyColumnState
import androidx.wear.compose.material3.Button
import androidx.wear.compose.material3.ButtonDefaults
import androidx.wear.compose.material3.CompactButton
import androidx.wear.compose.material3.EdgeButton
import androidx.wear.compose.material3.EdgeButtonSize
import androidx.wear.compose.material3.FilledIconButton
import androidx.wear.compose.material3.Icon
import androidx.wear.compose.material3.IconButtonDefaults
import androidx.wear.compose.material3.ListHeader
import androidx.wear.compose.material3.MaterialTheme
import androidx.wear.compose.material3.ScreenScaffold
import androidx.wear.compose.material3.SurfaceTransformation
import androidx.wear.compose.material3.Text
import androidx.wear.compose.material3.lazy.rememberTransformationSpec
import androidx.wear.compose.material3.lazy.transformedHeight
import dev.chronoweave.wear.R
import dev.chronoweave.wear.data.DayClock
import dev.chronoweave.wear.data.EmojiIcon
import dev.chronoweave.wear.data.GoalMath
import dev.chronoweave.wear.data.PomodoroEngine
import dev.chronoweave.wear.data.PomodoroPhase
import dev.chronoweave.wear.data.PomodoroTone
import dev.chronoweave.wear.data.StartGrace
import dev.chronoweave.wear.data.TimeMath
import dev.chronoweave.wear.data.WearPomodoro
import dev.chronoweave.wear.data.WearQuickActivity
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.data.WearTimer
import dev.chronoweave.wear.services.GlanceText
import dev.chronoweave.wear.ui.components.ActivityMark
import dev.chronoweave.wear.ui.components.BezelStepper
import dev.chronoweave.wear.ui.components.LocalAmbient
import dev.chronoweave.wear.ui.components.LocalNowState
import dev.chronoweave.wear.ui.components.activityColor
import dev.chronoweave.wear.ui.components.centerItemKey
import dev.chronoweave.wear.ui.components.rememberBezelSnapBehavior
import dev.chronoweave.wear.ui.components.rememberChronoHaptics
import dev.chronoweave.wear.ui.components.rememberSurfaceTransformation
import dev.chronoweave.wear.ui.theme.ChronoMotion
import dev.chronoweave.wear.ui.theme.ChronoShapes
import dev.chronoweave.wear.ui.theme.ChronoType
import dev.chronoweave.wear.ui.theme.LocalChronoAccent
import dev.chronoweave.wear.ui.theme.LocalChronoOnAccent
import dev.chronoweave.wear.ui.theme.LocalReducedMotion
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.onEach
import java.util.Date

private val RowTitleStyle = ChronoType.name.copy(lineHeight = 17.sp)
private val FavoriteEmojiStyle = ChronoType.name.copy(fontSize = 18.sp, lineHeight = 22.sp)
private val ExpressTitleStyle = ChronoType.name.copy(fontWeight = FontWeight.SemiBold)

/** From this font scale on, the Deck is the centred, scrolling list: nothing on it is ever clipped or shrunk. */
internal const val LARGE_TYPE_SCALE = 1.3f

/**
 * Page 0 of the home pager. Normally the circular instrument ([DeckDial]: one clock at a time inside the engraved
 * crown); with large type, the accessible scrolling list ([DeckList]) with exactly the same actions.
 */
@Composable
fun DeckScreen(
    state: WearState,
    onOpenDetail: (String) -> Unit,
    onToggle: (String) -> Unit,
    onStart: (String) -> Unit,
    onStartFree: () -> Unit,
    onSelect: (String) -> Unit,
    onOpenNewEntry: () -> Unit,
    onOpenGoals: () -> Unit,
    onOpenSettings: () -> Unit,
    onOpenPomodoro: () -> Unit = {},
    onOpenFavorites: () -> Unit = onOpenNewEntry,
    onOpenProjects: () -> Unit = onOpenNewEntry,
    onOpenTags: () -> Unit = onOpenNewEntry,
    onOpenMore: () -> Unit = onOpenSettings,
    /** Detail with «Empecé hace…» already open (the rewind control of the dial). */
    onRewind: (String) -> Unit = onOpenDetail,
    /** «Empecé hace…»: the latest real local start, adjustable with the bezel while live. */
    startGrace: StartGrace? = null,
    /** Page 0 of the home pager is the one on screen (the grace window ends when another page shows). */
    isActivePage: Boolean = true,
    onAdjust: (String, Long) -> Unit = { _, _ -> },
    onGraceEnd: (StartGrace) -> Unit = {},
    /** «Marca este momento»: queue a bookmark; the callback reports whether it was persisted. */
    onBookmark: (String, (Boolean) -> Unit) -> Unit = { _, _ -> },
) {
    if (LocalDensity.current.fontScale >= LARGE_TYPE_SCALE) {
        DeckList(
            state = state, onOpenDetail = onOpenDetail, onToggle = onToggle, onStart = onStart, onStartFree = onStartFree,
            onSelect = onSelect, onOpenNewEntry = onOpenNewEntry, onOpenGoals = onOpenGoals, onOpenSettings = onOpenSettings,
            onOpenPomodoro = onOpenPomodoro, startGrace = startGrace, isActivePage = isActivePage, onAdjust = onAdjust,
            onGraceEnd = onGraceEnd, onBookmark = onBookmark,
        )
    } else {
        DeckDial(
            state = state, onOpenDetail = onOpenDetail, onRewind = onRewind, onToggle = onToggle, onStartFree = onStartFree,
            onSelect = onSelect, onOpenNewEntry = onOpenNewEntry, onOpenFavorites = onOpenFavorites, onOpenProjects = onOpenProjects,
            onOpenTags = onOpenTags, onOpenMore = onOpenMore, onOpenSettings = onOpenSettings, startGrace = startGrace,
            isActivePage = isActivePage, onAdjust = onAdjust, onGraceEnd = onGraceEnd, onBookmark = onBookmark,
        )
    }
}

/**
 * Accessible list deck: "What is running?" first, "What can I start?" second.
 * Bezel: snap-scrolls the list; when it settles on a timer row, that timer becomes the focused/selected one
 * (Tile + Ongoing follow it), so one tap controls the intended clock.
 */
@Composable
private fun DeckList(
    state: WearState,
    onOpenDetail: (String) -> Unit,
    onToggle: (String) -> Unit,
    onStart: (String) -> Unit,
    onStartFree: () -> Unit,
    onSelect: (String) -> Unit,
    onOpenNewEntry: () -> Unit,
    onOpenGoals: () -> Unit,
    onOpenSettings: () -> Unit,
    onOpenPomodoro: () -> Unit = {},
    /** «Empecé hace…»: the latest real local start, adjustable with the bezel while live. */
    startGrace: StartGrace? = null,
    /** Page 0 of the home pager is the one on screen (the grace window ends when another page shows). */
    isActivePage: Boolean = true,
    onAdjust: (String, Long) -> Unit = { _, _ -> },
    onGraceEnd: (StartGrace) -> Unit = {},
    /** «Marca este momento»: queue a bookmark; the callback reports whether it was persisted. */
    onBookmark: (String, (Boolean) -> Unit) -> Unit = { _, _ -> },
    nowState: State<Long> = LocalNowState.current,
) {
    val listState = rememberTransformingLazyColumnState()
    val spec = rememberTransformationSpec()
    val snapBehavior = rememberBezelSnapBehavior(listState)
    val haptic = rememberChronoHaptics()
    val context = LocalContext.current

    // ---- «Empecé hace…» grace window (only subscribes to lifecycle/timers while a grace window exists) ------
    val graceTimer = remember(startGrace, state.activeTimers) { startGrace?.resolve(state.activeTimers) }
    val graceLive = if (startGrace != null) {
        rememberStartGraceLive(
            startGrace = startGrace,
            graceTimer = graceTimer,
            isActivePage = isActivePage,
            onGraceEnd = onGraceEnd,
        )
    } else {
        false
    }
    val graceStepper = remember { BezelStepper() }
    LaunchedEffect(graceLive) { graceStepper.reset() }

    // Bezel focus switch across active timers: commit the selection only once scrolling settles.
    val timerIds = remember(state.activeTimers) { state.activeTimers.map { it.id }.toSet() }
    val activeByQuickId = remember(state.activeTimers) {
        if (state.activeTimers.isEmpty()) emptyMap()
        else state.activeTimers.mapNotNull { t -> t.quickActivityId?.let { it to t.id } }.toMap()
    }
    val focusedTimerId = remember(state.activeTimers, state.selectedTimerId) {
        if (state.activeTimers.size > 1) state.focusedTimer?.id else null
    }
    LaunchedEffect(listState, timerIds) {
        if (timerIds.size <= 1) return@LaunchedEffect
        var userScrolled = false // only an actual bezel/touch scroll counts as an explicit selection
        snapshotFlow { listState.isScrollInProgress to listState.centerItemKey() }
            .onEach { if (it.first) userScrolled = true }
            .filter { !it.first && userScrolled }
            .distinctUntilChanged()
            .collect { (_, key) ->
                (key as? String)?.removePrefix("t:")?.takeIf { it in timerIds }?.let { id ->
                    haptic.segment() // bezel landed on another clock: it is now the focused one
                    onSelect(id)
                }
            }
    }

    // Nothing to start or control and no account yet: the edge button becomes the single, enabled copper "Pair" call to
    // action (the in-list pair pill is dropped so the action is not duplicated and the short list never overlaps the
    // edge button, which would make ScreenScaffold shrink it and fade its label).
    val pairCta = !state.isPaired && state.activeTimers.isEmpty() && state.quickActivities.isEmpty() &&
        state.projects.isEmpty() && state.tags.isEmpty()
    val colors = MaterialTheme.colorScheme
    val edgeColors = if (pairCta) {
        ButtonDefaults.buttonColors(
            containerColor = colors.primary,
            contentColor = colors.onPrimary,
        )
    } else {
        ButtonDefaults.buttonColors(
            containerColor = colors.secondary,
            contentColor = colors.onSecondary,
        )
    }
    val onEdgeClick = remember(pairCta, onOpenSettings, onOpenNewEntry) {
        { if (pairCta) onOpenSettings() else onOpenNewEntry() }
    }
    val onExpressClick = remember(haptic, onStartFree) {
        {
            haptic.confirm()
            onStartFree() // 1 tap, unfiltered: no favorite, project or tag; never interrupts other clocks
        }
    }
    val cfg = LocalConfiguration.current
    val sideInset = remember(cfg.screenWidthDp) { cfg.screenWidthDp.dp * 0.052f } // 5.2% side insets at the equator
    // Extra pole padding (≈3.5% of the round, 15px on a 432px Watch 6 Classic) so the curved clock never sits
    // over the header and the last pill can scroll fully clear of the EdgeButton.
    val pole = remember(cfg.screenHeightDp) { cfg.screenHeightDp.dp * 0.035f }

    ScreenScaffold(
        scrollState = listState,
        edgeButton = {
            EdgeButton(
                // Unpaired and empty: «Vincular». Otherwise «+ Nuevo» opens the new-entry sub-view
                // (free timer · by project · by tag · favorites).
                onClick = onEdgeClick,
                buttonSize = EdgeButtonSize.Small,
                colors = edgeColors,
            ) {
                Text(
                    stringResource(if (pairCta) R.string.pair_button else R.string.new_entry_button),
                    color = edgeColors.contentColor,
                )
            }
        },
    ) { contentPadding ->
        Box(
            Modifier
                .fillMaxSize()
                // Runs BEFORE the list's snap behavior, and only while the grace window is live: one detent back
                // rewinds the start 1 min, one forward undoes it (never past "now"). Otherwise the bezel scrolls.
                .onPreRotaryScrollEvent { event ->
                    val t = graceTimer?.takeIf { graceLive } ?: return@onPreRotaryScrollEvent false
                    val steps = graceStepper.feed(event.verticalScrollPixels)
                    if (steps != 0) {
                        val delta = StartGrace.deltaForSteps(steps, t.currentElapsedMs(System.currentTimeMillis()))
                        if (delta == null) {
                            haptic.reject()
                        } else {
                            haptic.tick()
                            onAdjust(t.id, delta)
                        }
                    }
                    true
                },
        ) {
            TransformingLazyColumn(
                state = listState,
                contentPadding = PaddingValues(
                    top = contentPadding.calculateTopPadding() + pole,
                    bottom = contentPadding.calculateBottomPadding() + pole,
                ),
                rotaryScrollableBehavior = snapBehavior,
                modifier = Modifier.fillMaxSize().padding(horizontal = sideInset),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                val hasActive = state.activeTimers.isNotEmpty()
                item(key = "header") {
                    ListHeader(modifier = Modifier.fillMaxWidth().transformedHeight(this, spec), transformation = rememberSurfaceTransformation(spec)) {
                        Text(
                            if (pairCta) stringResource(R.string.not_paired) else GlanceText.countLabel(context, state),
                            style = if (hasActive) ChronoType.meta else ChronoType.name,
                            color = if (hasActive) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.onSurface,
                        )
                    }
                }
                if (hasActive) {
                    // Active clocks always sit first at the equator so lifting the wrist shows the running timer & Pause immediately.
                    items(state.activeTimers, key = { "t:" + it.id }) { timer ->
                        val onOpenRow = remember(timer.id, onOpenDetail) { { onOpenDetail(timer.id) } }
                        val onToggleRow = remember(timer.id, onToggle, haptic) {
                            {
                                haptic.confirm()
                                onToggle(timer.id)
                            }
                        }
                        val onBookmarkRow: (() -> Unit)? = remember(timer.id, timer.isRunning, onBookmark, haptic) {
                            if (timer.isRunning) {
                                { onBookmark(timer.id) { saved -> if (saved) haptic.doubleTick() else haptic.reject() } }
                            } else {
                                null
                            }
                        }
                        TimerRow(
                            timer = timer,
                            nowState = nowState,
                            focused = timer.id == focusedTimerId,
                            graceActive = graceLive && graceTimer?.id == timer.id,
                            onOpen = onOpenRow,
                            onToggle = onToggleRow,
                            onBookmark = onBookmarkRow,
                        )
                    }
                }
                item(key = "status") {
                    StatusPills(state, nowState, onOpenGoals, onOpenSettings)
                }
                if (!pairCta) {
                    item(key = "express") {
                        ExpressStartPill(
                            modifier = Modifier.fillMaxWidth().transformedHeight(this, spec),
                            transformation = rememberSurfaceTransformation(spec),
                            onClick = onExpressClick,
                        )
                    }
                }
                if (!pairCta || state.pomodoro != null) {
                    item(key = "pomodoro") {
                        PomodoroChip(
                            state = state,
                            nowState = nowState,
                            modifier = Modifier.fillMaxWidth().transformedHeight(this, spec),
                            transformation = rememberSurfaceTransformation(spec),
                            onClick = onOpenPomodoro,
                        )
                    }
                }
                if (state.quickActivities.isNotEmpty()) {
                    item(key = "fav_header") {
                        ListHeader(modifier = Modifier.fillMaxWidth().transformedHeight(this, spec), transformation = rememberSurfaceTransformation(spec)) {
                            Text(stringResource(R.string.favorites), style = ChronoType.meta, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                    }
                    items(state.quickActivities, key = { "f:" + it.id }) { fav ->
                        val activeId = activeByQuickId[fav.id]
                        val onFavClick = remember(fav.id, activeId, onOpenDetail, onStart, haptic) {
                            {
                                if (activeId != null) {
                                    onOpenDetail(activeId) // already active: focus its clock instead of duplicating
                                } else {
                                    haptic.confirm()
                                    onStart(fav.id) // never interrupts other running clocks
                                }
                            }
                        }
                        FavoritePill(
                            activity = fav,
                            active = activeId != null,
                            modifier = Modifier.fillMaxWidth().transformedHeight(this, spec),
                            transformation = rememberSurfaceTransformation(spec),
                            onClick = onFavClick,
                        )
                    }
                }
                if (!state.isPaired && !pairCta) {
                    item(key = "pair") {
                        Button(
                            onClick = onOpenSettings,
                            modifier = Modifier.fillMaxWidth().transformedHeight(this, spec),
                            transformation = rememberSurfaceTransformation(spec),
                            colors = ButtonDefaults.filledTonalButtonColors(),
                            icon = { Icon(painterResource(R.drawable.ic_settings), contentDescription = null) },
                            label = { Text(stringResource(R.string.pair_title)) },
                        )
                    }
                }
            }
        }
    }
}

@Composable
internal fun rememberStartGraceLive(
    startGrace: StartGrace,
    graceTimer: WearTimer?,
    isActivePage: Boolean,
    onGraceEnd: (StartGrace) -> Unit,
): Boolean {
    val ambient = LocalAmbient.current.isAmbient
    val lifecycleState by LocalLifecycleOwner.current.lifecycle.currentStateFlow.collectAsStateWithLifecycle()
    // The new row may land one frame after the window opens: only a row that was seen and then vanished counts as stopped.
    var graceSeen by remember(startGrace) { mutableStateOf(false) }
    if (graceTimer != null && !graceSeen) graceSeen = true
    val graceCancelled = !isActivePage || ambient || !lifecycleState.isAtLeast(Lifecycle.State.RESUMED) ||
        (graceTimer != null && !graceTimer.isRunning) || (graceTimer == null && graceSeen)
    LaunchedEffect(startGrace) {
        delay(startGrace.remainingMs(SystemClock.elapsedRealtime())) // never restarted by a bezel detent
        onGraceEnd(startGrace)
    }
    LaunchedEffect(startGrace, graceCancelled) {
        if (graceCancelled) onGraceEnd(startGrace) // pause / stop / page left / ambient
    }
    DisposableEffect(startGrace) {
        onDispose { onGraceEnd(startGrace) } // screen left (detail, settings…): the window does not survive
    }
    return !graceCancelled && graceTimer?.isRunning == true
}

/** Compact top pills: today's goal progress (→ Goals dial) and sync state / queue (→ Pairing & settings). */
@Composable
private fun StatusPills(
    state: WearState,
    nowState: State<Long>,
    onOpenGoals: () -> Unit,
    onOpenSettings: () -> Unit,
) {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(4.dp, Alignment.CenterHorizontally)) {
        val tonalColors = ButtonDefaults.filledTonalButtonColors()
        CompactButton(
            onClick = onOpenGoals,
            icon = { Icon(painterResource(R.drawable.ic_goal), contentDescription = stringResource(R.string.goals), modifier = Modifier.size(16.dp)) },
            label = { LiveGoalLabel(state = state, nowState = nowState) },
            colors = tonalColors,
        )
        val pending = state.pendingActions.size
        val syncIcon = when {
            pending > 0 || state.lastSyncError != null -> R.drawable.ic_offline
            else -> R.drawable.ic_sync
        }
        CompactButton(
            onClick = onOpenSettings,
            icon = { Icon(painterResource(syncIcon), contentDescription = stringResource(R.string.settings), modifier = Modifier.size(16.dp)) },
            label = if (pending > 0) ({ Text(pluralStringResource(R.plurals.pending_count, pending, pending), style = ChronoType.meta) }) else null,
            colors = tonalColors,
        )
    }
}

/**
 * Leaf goal/total label: integer-bucketed derivedStateOf so it recomposes only when % or minute actually changes.
 * The percentage always compares a daily goal with time measured by that same goal's scope.
 */
@Composable
private fun LiveGoalLabel(state: WearState, nowState: State<Long>) {
    val daily = remember(state) { GoalMath.dailyGoal(state, nowState.value) }
    val hasRunning = state.hasRunning
    val bucket by remember(state, daily, hasRunning, nowState) {
        derivedStateOf {
            val now = nowState.value
            val dayStart = DayClock.startOfDay(now)
            if (daily != null) {
                (TimeMath.fraction(daily.elapsedNow(state, now, dayStart), daily.targetMs) * 100f).toInt()
            } else {
                (state.todayTotalSince(now, dayStart).coerceAtLeast(0L) / 60_000L).toInt()
            }
        }
    }
    val label = remember(bucket, daily) {
        if (daily != null) "$bucket%" else TimeMath.compact(bucket * 60_000L)
    }
    Text(label, style = ChronoType.meta)
}

/**
 * 64dp+ active row. Leading area (glyph + name + elapsed) opens details; trailing 48dp target pauses/resumes.
 * Separate targets and accessibility actions, no nested buttons, Stop never sits next to Pause here.
 * Ticking is strictly isolated to [LiveTimerClock] so the row container never recomposes on 1-second ticks.
 */
@Composable
private fun TimerRow(
    timer: WearTimer,
    nowState: State<Long>,
    focused: Boolean,
    onOpen: () -> Unit,
    onToggle: () -> Unit,
    /** «Desde HH:MM · Gira para ajustar» while the start grace window is live on this row. */
    graceActive: Boolean = false,
    /** Long-press / TalkBack «Marca este momento»; null while paused. */
    onBookmark: (() -> Unit)? = null,
) {
    val colors = MaterialTheme.colorScheme
    val running = timer.isRunning
    val cornerState = animateDpAsState(if (running) ChronoShapes.running else ChronoShapes.paused, ChronoMotion.spatial(), label = "corner")
    val containerState = animateColorAsState(if (running) colors.primaryContainer else colors.tertiaryContainer, ChronoMotion.ink(), label = "container")
    val onContainer = if (running) colors.onPrimaryContainer else colors.onTertiaryContainer
    val accent = LocalChronoAccent.current
    val stateLabel = stringResource(if (running) R.string.state_running else R.string.state_paused)
    val toggleLabel = stringResource(if (running) R.string.action_pause else R.string.action_resume)
    val displayTitle = timer.title.ifBlank { stringResource(R.string.free_timer) }
    // Large type: move Pause to the detail view rather than squeezing two targets onto a narrow chord.
    val showToggle = LocalDensity.current.fontScale < 1.3f
    val bookmarkLabel = stringResource(R.string.action_bookmark)
    val openDetailLabel = stringResource(R.string.a11y_open_detail)
    val context = LocalContext.current
    // Keep the last value while the hint fades out, so the 200 ms exit never shows an empty line.
    var lastSince by remember { mutableStateOf<Long?>(null) }
    if (graceActive) {
        lastSince = remember(timer) { StartGrace.sinceEpochMs(timer, System.currentTimeMillis()) }
    }
    val fade = if (LocalReducedMotion.current) 0 else 200
    // Minute-bucketed elapsed for semantics: read inside semantics{} so TimerRow never recomposes per second.
    val elapsedMinutes = remember(timer, running, nowState) {
        derivedStateOf {
            (if (running) timer.currentElapsedMs(nowState.value) else timer.accumulatedMs) / 60_000L
        }
    }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 64.dp)
            .graphicsLayer {
                clip = true
                shape = when (val c = cornerState.value) {
                    ChronoShapes.running -> ChronoShapes.runningCard
                    ChronoShapes.paused -> ChronoShapes.pausedCard
                    else -> RoundedCornerShape(c)
                }
            }
            .drawWithContent {
                drawRect(containerState.value)
                drawContent()
                if (focused) {
                    val strokePx = 2.dp.toPx()
                    val half = strokePx / 2f
                    val r = (cornerState.value.toPx() - half).coerceAtLeast(0f)
                    drawRoundRect(
                        color = accent,
                        topLeft = Offset(half, half),
                        size = Size(size.width - strokePx, size.height - strokePx),
                        cornerRadius = CornerRadius(r, r),
                        style = Stroke(strokePx),
                    )
                }
            }
            .semantics {
                customActions = if (onBookmark != null) {
                    listOf(
                        CustomAccessibilityAction(toggleLabel) { onToggle(); true },
                        CustomAccessibilityAction(bookmarkLabel) { onBookmark(); true },
                    )
                } else {
                    listOf(CustomAccessibilityAction(toggleLabel) { onToggle(); true })
                }
            },
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Row(
            modifier = Modifier
                .weight(1f)
                .heightIn(min = 64.dp)
                // Tap opens detail; a long press (running only) bookmarks this moment. combinedClickable consumes the
                // long press, so the two never fire together. Pause stays a separate trailing target.
                .combinedClickable(
                    onClickLabel = openDetailLabel,
                    onLongClickLabel = if (onBookmark != null) bookmarkLabel else null,
                    onLongClick = onBookmark,
                    hapticFeedbackEnabled = false, // the bookmark confirms with its own double tick once persisted
                    onClick = onOpen,
                )
                .semantics(mergeDescendants = true) {
                    contentDescription = "$displayTitle, $stateLabel, ${TimeMath.compact(elapsedMinutes.value * 60_000L)}"
                }
                .padding(start = 10.dp, end = 2.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            ActivityMark(icon = timer.icon, running = running, color = if (running) activityColor(timer.colorHex) else colors.tertiary)
            Spacer(Modifier.width(6.dp))
            Column {
                // Two compact lines before an ellipsis: "Deep Work" must never read "Deep W…" next to a 48dp target.
                Text(
                    displayTitle,
                    style = RowTitleStyle,
                    color = onContainer,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                LiveTimerClock(timer = timer, color = onContainer, nowState = nowState)
                AnimatedVisibility(
                    visible = graceActive,
                    enter = fadeIn(tween(fade)),
                    exit = fadeOut(tween(fade)) + shrinkVertically(tween(fade)),
                ) {
                    val since = remember(lastSince) {
                        lastSince?.let { DateFormat.getTimeFormat(context).format(Date(it)) }.orEmpty()
                    }
                    Text(
                        stringResource(R.string.start_grace_hint, since),
                        style = ChronoType.meta,
                        color = onContainer,
                        maxLines = 2,
                        modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                    )
                }
            }
        }
        if (showToggle) {
            FilledIconButton(
                onClick = onToggle,
                modifier = Modifier.padding(end = 4.dp).size(48.dp),
                colors = IconButtonDefaults.filledIconButtonColors(
                    containerColor = if (running) colors.primary else colors.tertiary,
                    contentColor = if (running) colors.onPrimary else colors.onTertiary,
                ),
            ) {
                Icon(painterResource(if (running) R.drawable.ic_pause else R.drawable.ic_play), contentDescription = toggleLabel)
            }
        }
    }
}

/** Tiny ticking leaf: only this single Text recomposes once per second while [timer] is running. */
@Composable
private fun LiveTimerClock(timer: WearTimer, color: Color, nowState: State<Long>) {
    val elapsedMs = if (timer.isRunning) timer.currentElapsedMs(nowState.value) else timer.accumulatedMs
    Text(TimeMath.clock(elapsedMs), style = ChronoType.rowTimer, color = color, maxLines = 1)
}

/** 52dp Mineral Sage pill with Play. */
@Composable
private fun FavoritePill(
    activity: WearQuickActivity,
    active: Boolean,
    modifier: Modifier,
    transformation: SurfaceTransformation,
    onClick: () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    val emoji = remember(activity.icon) { EmojiIcon.displayable(activity.icon) }
    Button(
        onClick = onClick,
        modifier = modifier.heightIn(min = 52.dp),
        transformation = transformation,
        shape = ChronoShapes.pill,
        colors = ButtonDefaults.buttonColors(
            containerColor = colors.secondaryContainer,
            contentColor = colors.onSecondaryContainer,
            secondaryContentColor = colors.secondary,
            iconColor = colors.secondary,
        ),
        icon = {
            if (emoji != null) Text(emoji, style = FavoriteEmojiStyle, maxLines = 1)
            else Icon(painterResource(R.drawable.ic_play), contentDescription = null)
        },
        label = { Text(activity.title, style = ChronoType.name, maxLines = 1, overflow = TextOverflow.Ellipsis) },
        secondaryLabel = if (active) ({ Text(stringResource(R.string.already_active), style = ChronoType.meta) }) else null,
    )
}

/**
 * The deck's 1-tap Express Start: a copper (synced accent) pill «▶ Inicio rápido · Tiempo libre» that starts an
 * unfiltered free timer (no favorite, project or tag needed). Shown whenever the deck is not the pair call to action,
 * idle or alongside running clocks.
 */
@Composable
private fun ExpressStartPill(
    modifier: Modifier,
    transformation: SurfaceTransformation,
    onClick: () -> Unit,
) {
    val accent = LocalChronoAccent.current
    val onAccent = LocalChronoOnAccent.current
    val a11y = stringResource(R.string.express_start_free_a11y)
    Button(
        onClick = onClick,
        modifier = modifier.heightIn(min = 52.dp).semantics { contentDescription = a11y },
        transformation = transformation,
        shape = ChronoShapes.pill,
        colors = ButtonDefaults.buttonColors(
            containerColor = accent,
            contentColor = onAccent,
            secondaryContentColor = onAccent,
            iconColor = onAccent,
        ),
        icon = { Icon(painterResource(R.drawable.ic_play), contentDescription = null) },
        label = { Text(stringResource(R.string.express_start), style = ExpressTitleStyle, maxLines = 1) },
        secondaryLabel = {
            Text(
                stringResource(R.string.free_timer),
                style = ChronoType.meta,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        },
    )
}

/** Pomodoro entry: «Pomodoro · 25 · 45 · 50 min» when idle, «Enfoque · 1/4 · 12:30» while a block runs. */
@Composable
private fun PomodoroChip(
    state: WearState,
    nowState: State<Long>,
    modifier: Modifier,
    transformation: SurfaceTransformation,
    onClick: () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    val p = state.pomodoro?.takeIf { it.isActive }
    val tone = PomodoroEngine.tone(p, state.activeTimers)
    val toneColor = when (tone) {
        PomodoroTone.FOCUS -> LocalChronoAccent.current
        PomodoroTone.BREAK -> colors.secondary
        PomodoroTone.PAUSED -> colors.tertiary
        PomodoroTone.IDLE -> colors.onSurfaceVariant
    }
    val cycle = if (p == null) {
        stringResource(R.string.pomo_deck_idle)
    } else {
        val label = stringResource(
            when {
                p.isBreakReady -> R.string.pomo_block_done
                p.phase == PomodoroPhase.FOCUS -> R.string.pomo_focus
                p.phase == PomodoroPhase.LONG_BREAK -> R.string.pomo_long_break
                else -> R.string.pomo_short_break
            },
        )
        stringResource(R.string.pomo_cycle, label, PomodoroEngine.displayBlock(p), p.cyclesPerLongBreak)
    }
    val ticking = p != null && !p.isBreakReady && tone != PomodoroTone.PAUSED
    Button(
        onClick = onClick,
        modifier = modifier.heightIn(min = 52.dp),
        transformation = transformation,
        shape = ChronoShapes.pill,
        colors = ButtonDefaults.filledTonalButtonColors(),
        icon = {
            Canvas(Modifier.size(20.dp)) {
                val stroke = 2.dp.toPx()
                val strokeStyle = Stroke(stroke)
                drawCircle(colors.outlineVariant, radius = size.minDimension / 2f - stroke, style = strokeStyle)
                val frac = if (p != null) {
                    PomodoroEngine.progress(p, state.activeTimers, if (ticking) nowState.value else 0L)
                } else {
                    0f
                }
                if (frac > 0f) {
                    drawArc(
                        toneColor, startAngle = -90f, sweepAngle = 360f * frac, useCenter = false,
                        topLeft = Offset(stroke, stroke), size = Size(size.width - 2 * stroke, size.height - 2 * stroke), style = strokeStyle,
                    )
                }
            }
        },
        label = { Text(stringResource(R.string.pomodoro), style = ChronoType.name, maxLines = 1) },
        secondaryLabel = {
            PomodoroChipSubtitle(
                pomo = p,
                timers = state.activeTimers,
                cycle = cycle,
                ticking = ticking,
                toneColor = toneColor,
                nowState = nowState,
            )
        },
    )
}

@Composable
private fun PomodoroChipSubtitle(
    pomo: WearPomodoro?,
    timers: List<WearTimer>,
    cycle: String,
    ticking: Boolean,
    toneColor: Color,
    nowState: State<Long>,
) {
    val text = if (pomo == null || pomo.isBreakReady) {
        cycle
    } else {
        val now = if (ticking) nowState.value else 0L
        "$cycle · ${TimeMath.countdown(PomodoroEngine.remainingMs(pomo, timers, now))}"
    }
    Text(text, style = ChronoType.meta, color = toneColor, maxLines = 1, overflow = TextOverflow.Ellipsis)
}
