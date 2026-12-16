package dev.chronoweave.wear.ui.deck

import android.text.format.DateFormat
import androidx.annotation.DrawableRes
import androidx.annotation.StringRes
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.animate
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.wear.compose.material3.Icon
import androidx.wear.compose.material3.MaterialTheme
import androidx.wear.compose.material3.ScreenScaffold
import androidx.wear.compose.material3.Text
import dev.chronoweave.wear.R
import dev.chronoweave.wear.data.DayClock
import dev.chronoweave.wear.data.GoalMath
import dev.chronoweave.wear.data.StartGrace
import dev.chronoweave.wear.data.TimeMath
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.data.WearTimer
import dev.chronoweave.wear.ui.components.ActivityMark
import dev.chronoweave.wear.ui.components.ChronoHaptics
import dev.chronoweave.wear.ui.components.DialInk
import dev.chronoweave.wear.ui.components.DialMando
import dev.chronoweave.wear.ui.components.FixedScreenScrollInfo
import dev.chronoweave.wear.ui.components.InstrumentTimeText
import dev.chronoweave.wear.ui.components.LocalNowState
import dev.chronoweave.wear.ui.components.MandoForm
import dev.chronoweave.wear.ui.components.StatusGlyph
import dev.chronoweave.wear.ui.components.WatchDial
import dev.chronoweave.wear.ui.components.activityColor
import dev.chronoweave.wear.ui.components.bezelSteps
import dev.chronoweave.wear.ui.components.rememberChronoHaptics
import dev.chronoweave.wear.ui.components.verticalSteps
import dev.chronoweave.wear.ui.theme.ChronoMotion
import dev.chronoweave.wear.ui.theme.ChronoType
import dev.chronoweave.wear.ui.theme.LocalChronoAccent
import dev.chronoweave.wear.ui.theme.LocalChronoOnAccent
import dev.chronoweave.wear.ui.theme.LocalReducedMotion
import kotlinx.coroutines.delay
import java.util.Date
import kotlin.math.abs

private val DigitsLarge = ChronoType.elapsedHero.copy(fontSize = 36.sp, lineHeight = 40.sp)
private val DigitsLong = ChronoType.elapsedHero.copy(fontSize = 26.sp, lineHeight = 32.sp)

/** How long a stop must hold before it becomes the Tile's and Ongoing's focused clock. */
private const val SETTLE_MS = 350L

/** Where the incoming face starts, as a fraction of its 24 dp travel. */
private const val LEAN = 0.35f

/**
 * The living chronograph: one clock at a time inside the engraved crown. The lit seconds explain the last digits, the
 * time is the widest thing on the dial and the three controls rest on an arc at 8, 6 and 4. The bezel (or a vertical
 * swipe) walks [DeckTrack]; passing over a stop never starts or stops anything.
 */
@Composable
internal fun DeckDial(
    state: WearState,
    onOpenDetail: (String) -> Unit,
    onRewind: (String) -> Unit,
    onToggle: (String) -> Unit,
    onStartFree: () -> Unit,
    onSelect: (String) -> Unit,
    onOpenNewEntry: () -> Unit,
    onOpenFavorites: () -> Unit,
    onOpenProjects: () -> Unit,
    onOpenTags: () -> Unit,
    onOpenMore: () -> Unit,
    onOpenSettings: () -> Unit,
    startGrace: StartGrace?,
    isActivePage: Boolean,
    onAdjust: (String, Long) -> Unit,
    onGraceEnd: (StartGrace) -> Unit,
    onBookmark: (String, (Boolean) -> Unit) -> Unit,
    nowState: State<Long> = LocalNowState.current,
) {
    val haptics = rememberChronoHaptics()
    /** 1 dp of the 192 dp master, on this round. */
    val unit: Dp = (LocalConfiguration.current.screenWidthDp / 192f).dp

    val timers = remember(state.activeTimers) { DeckTrack.order(state.activeTimers) }
    val hasCatalog = state.quickActivities.isNotEmpty() || state.projects.isNotEmpty() || state.tags.isNotEmpty()
    val track = remember(timers, hasCatalog) { DeckTrack.stops(timers, hasCatalog) }

    var raw by remember { mutableStateOf(state.focusedTimer?.let { DeckCursor(DeckTrack.clock(it)) } ?: DeckCursor(DeckStop.Express)) }
    val cursor = remember(raw, track, state.selectedTimerId) { DeckTrack.settle(raw, track, timers, state.focusedTimer) }
    val shownTimer = remember(cursor, timers) { DeckTrack.resolve(cursor.stop, timers) }

    // A clock started or chosen elsewhere comes to the dial; our own selection echoing back, or the same clock under
    // its new server id, moves nothing.
    val selectedKey = state.timer(state.selectedTimerId)?.let { it.clientRef ?: it.id }
    val followed = remember { arrayOf(selectedKey) }
    LaunchedEffect(selectedKey) {
        if (selectedKey != null && selectedKey != followed[0]) {
            state.timer(state.selectedTimerId)?.let { raw = DeckCursor(DeckTrack.clock(it)) }
        }
        followed[0] = selectedKey
    }

    // The face leans the way the bezel turned and settles: one spring, read only by the layer.
    val lean = remember { mutableFloatStateOf(0f) }
    var moves by remember { mutableIntStateOf(0) }
    val reduced = LocalReducedMotion.current
    val settleSpec = ChronoMotion.select<Float>()
    LaunchedEffect(moves) { if (lean.floatValue != 0f) animate(lean.floatValue, 0f, animationSpec = settleSpec) { v, _ -> lean.floatValue = v } }

    val graceTimer = remember(startGrace, state.activeTimers) { startGrace?.resolve(state.activeTimers) }
    val graceLive = startGrace != null && rememberStartGraceLive(startGrace, graceTimer, isActivePage, onGraceEnd)
    val bound = remember { booleanArrayOf(false) }

    val onStep: (Int) -> Unit = { steps ->
        val rewinding = graceTimer?.takeIf { graceLive && it.id == shownTimer?.id }
        if (rewinding != null) {
            val delta = StartGrace.deltaForSteps(steps, rewinding.currentElapsedMs(System.currentTimeMillis()))
            if (delta == null) haptics.reject() else { haptics.tick(); onAdjust(rewinding.id, delta) }
        } else {
            val direction = if (steps > 0) 1 else -1
            var at = cursor
            var coarse = false
            for (i in 0 until abs(steps)) {
                val next = DeckTrack.step(at, track, direction) ?: break
                coarse = coarse || DeckTrack.changesCategory(at, next)
                at = next
            }
            if (at == cursor) {
                if (!bound[0]) haptics.reject()
                bound[0] = true
            } else {
                bound[0] = false
                if (coarse) haptics.segment() else haptics.tick()
                raw = at
                if (!reduced) lean.floatValue = LEAN * direction
                moves++
            }
        }
    }

    // Only a clock the user stopped on becomes the focused one (Tile and Ongoing follow it).
    LaunchedEffect(cursor, moves) {
        val clock = shownTimer ?: return@LaunchedEffect
        if (moves == 0 || clock.id == state.selectedTimerId) return@LaunchedEffect
        delay(SETTLE_MS)
        followed[0] = clock.clientRef ?: clock.id
        onSelect(clock.id)
    }

    val accent = LocalChronoAccent.current
    val ringTarget = if (shownTimer != null && !shownTimer.isRunning) DialInk.ochre else accent
    val ring = animateColorAsState(ringTarget, ChronoMotion.ink(), label = "crown")

    ScreenScaffold(scrollInfoProvider = FixedScreenScrollInfo, timeText = { InstrumentTimeText(unit * 9) }) { _ ->
        Box(
            Modifier
                .fillMaxSize()
                .verticalSteps(enabled = isActivePage, onStep = onStep)
                .bezelSteps(enabled = isActivePage, haptics = false, onStep = onStep),
            contentAlignment = Alignment.Center,
        ) {
            WatchDial(
                position = { shownTimer?.let { secondOf(it, nowState.value) } ?: 0f },
                ink = { ring.value },
                lit = shownTimer != null,
            )
            Box(
                Modifier.fillMaxSize().graphicsLayer {
                    translationY = lean.floatValue * 24.dp.toPx()
                    alpha = (1f - abs(lean.floatValue)).coerceIn(0f, 1f)
                },
                contentAlignment = Alignment.Center,
            ) {
                if (shownTimer != null) {
                    ClockFace(
                        timer = shownTimer,
                        position = timers.indexOf(shownTimer) + 1,
                        count = timers.size,
                        state = state,
                        unit = unit,
                        nowState = nowState,
                        grace = graceLive && graceTimer?.id == shownTimer.id,
                        haptics = haptics,
                        onStep = onStep,
                        onOpenDetail = onOpenDetail,
                        onRewind = onRewind,
                        onToggle = onToggle,
                        onBookmark = onBookmark,
                        onOpenMore = onOpenMore,
                    )
                } else {
                    DoorFace(
                        stop = cursor.stop,
                        atRest = timers.isEmpty(),
                        hasCatalog = hasCatalog,
                        state = state,
                        unit = unit,
                        haptics = haptics,
                        onStep = onStep,
                        onStartFree = onStartFree,
                        onOpen = { stop ->
                            when (stop) {
                                DeckStop.Favorites -> onOpenFavorites()
                                DeckStop.Projects -> onOpenProjects()
                                DeckStop.Tags -> onOpenTags()
                                DeckStop.NewEntry -> onOpenNewEntry()
                                DeckStop.More -> if (hasCatalog || state.isPaired || timers.isNotEmpty()) onOpenMore() else onOpenSettings()
                                else -> Unit
                            }
                        },
                    )
                }
            }
        }
    }
}

/** The second the last digits show: 36 for `1:24:36`. A paused clock keeps its own, frozen. */
private fun secondOf(timer: WearTimer, now: Long): Float =
    ((if (timer.isRunning) timer.currentElapsedMs(now) else timer.accumulatedMs) / 1_000L % 60L).toFloat()

@Composable
private fun BoxScope.ClockFace(
    timer: WearTimer,
    position: Int,
    count: Int,
    state: WearState,
    unit: Dp,
    nowState: State<Long>,
    grace: Boolean,
    haptics: ChronoHaptics,
    onStep: (Int) -> Unit,
    onOpenDetail: (String) -> Unit,
    onRewind: (String) -> Unit,
    onToggle: (String) -> Unit,
    onBookmark: (String, (Boolean) -> Unit) -> Unit,
    onOpenMore: () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    val accent = LocalChronoAccent.current
    val running = timer.isRunning
    val title = timer.title.ifBlank { stringResource(R.string.free_timer) }
    val place = if (count > 1) stringResource(R.string.goal_position, position, count) else null
    val stateLabel = stringResource(if (running) R.string.state_running else R.string.state_paused)
    val toggleLabel = stringResource(if (running) R.string.action_pause else R.string.action_resume)
    val bookmarkLabel = stringResource(R.string.action_bookmark)
    val rewindLabel = stringResource(R.string.started_ago)
    val nextLabel = stringResource(R.string.deck_next)
    val previousLabel = stringResource(R.string.deck_previous)
    val moreLabel = stringResource(R.string.deck_more)

    val bookmark = { onBookmark(timer.id) { saved -> if (saved) haptics.doubleTick() else haptics.reject() } }
    val toggle = { haptics.confirm(); onToggle(timer.id) }
    val minutes = remember(timer, nowState) {
        derivedStateOf { (if (running) timer.currentElapsedMs(nowState.value) else timer.accumulatedMs) / 60_000L }
    }

    // Project badge, name and place among the active clocks; the steady dot becomes ochre bars on pause.
    Row(
        Modifier.offset(y = unit * -50).widthIn(max = unit * 112).clearAndSetSemantics {},
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        ActivityMark(timer.icon, running = true, color = activityColor(timer.colorHex), size = 14.dp)
        Text(title, style = ChronoType.name, color = DialInk.name, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
        if (place != null) Text("· $place", style = ChronoType.name, color = DialInk.name, maxLines = 1)
        StatusGlyph(running = running, color = if (running) accent else DialInk.ochre, modifier = Modifier.size(12.dp))
    }
    Box(Modifier.offset(y = unit * -34).widthIn(max = unit * 128)) {
        if (grace) GraceHint(timer) else DaySummary(state, nowState)
    }
    ClockDigits(timer, nowState, Modifier.offset(y = unit * -11))

    // The whole upper centre answers to the time: tap = detail, long press = bookmark.
    Box(
        Modifier
            .offset(y = unit * -27)
            .size(width = unit * 124, height = unit * 58)
            .combinedClickable(
                interactionSource = null,
                indication = null,
                onClickLabel = stringResource(R.string.a11y_open_detail),
                onLongClickLabel = if (running) bookmarkLabel else null,
                onLongClick = if (running) bookmark else null,
                hapticFeedbackEnabled = false,
                onClick = { onOpenDetail(timer.id) },
            )
            .semantics {
                contentDescription = listOfNotNull(title, place, TimeMath.compact(minutes.value * 60_000L)).joinToString(", ")
                stateDescription = stateLabel
                customActions = listOf(
                    CustomAccessibilityAction(nextLabel) { onStep(1); true },
                    CustomAccessibilityAction(previousLabel) { onStep(-1); true },
                    CustomAccessibilityAction(moreLabel) { onOpenMore(); true },
                )
            },
    )

    DialMando(
        icon = R.drawable.ic_rewind,
        label = rewindLabel,
        container = colors.surfaceContainerHigh,
        content = DialInk.name,
        onClick = { haptics.segment(); onRewind(timer.id) },
        modifier = Modifier.offset(x = unit * -52, y = unit * 29),
        iconSize = 22.dp,
    )
    DialMando(
        icon = if (running) R.drawable.ic_pause else R.drawable.ic_play,
        label = toggleLabel,
        container = if (running) accent else DialInk.ochre,
        content = if (running) LocalChronoOnAccent.current else DialInk.onOchre,
        onClick = toggle,
        modifier = Modifier.offset(y = unit * 48),
        form = if (running) MandoForm.RUNNING else MandoForm.PAUSED,
    )
    if (running) {
        DialMando(
            icon = R.drawable.ic_bookmark,
            label = bookmarkLabel,
            container = colors.secondaryContainer,
            content = DialInk.sage,
            onClick = { bookmark() },
            modifier = Modifier.offset(x = unit * 52, y = unit * 29),
            iconSize = 22.dp,
        )
    }
}

/** The only text that changes every second. Its width is reserved by format, up to 100 hours. */
@Composable
private fun ClockDigits(timer: WearTimer, nowState: State<Long>, modifier: Modifier) {
    val text = TimeMath.clock(if (timer.isRunning) timer.currentElapsedMs(nowState.value) else timer.accumulatedMs)
    val roomy = LocalConfiguration.current.screenWidthDp >= 200 && LocalDensity.current.fontScale <= 1.1f
    val style = when {
        text.length >= 8 -> DigitsLong
        roomy || text.length <= 5 -> DigitsLarge
        else -> ChronoType.elapsedHero
    }
    Text(text, style = style, color = DialInk.ivory, maxLines = 1, softWrap = false, modifier = modifier.clearAndSetSemantics {})
}

/** «Desde HH:mm · Gira para ajustar», only while the 5 s after a local start last. */
@Composable
private fun GraceHint(timer: WearTimer) {
    val context = LocalContext.current
    val since = remember(timer) {
        DateFormat.getTimeFormat(context).format(Date(StartGrace.sinceEpochMs(timer, System.currentTimeMillis())))
    }
    Text(
        stringResource(R.string.start_grace_hint, since),
        style = ChronoType.meta,
        color = DialInk.ivory,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
    )
}

/** Today's total with its daily goal, and the offline queue when there is one. Changes once a minute at most. */
@Composable
private fun DaySummary(state: WearState, nowState: State<Long>) {
    val daily = remember(state) { GoalMath.dailyGoal(state, nowState.value) }
    val totalMin by remember(state, nowState) {
        derivedStateOf { nowState.value.let { state.todayTotalSince(it, DayClock.startOfDay(it)) } / 60_000L }
    }
    val percent by remember(state, daily, nowState) {
        derivedStateOf {
            if (daily == null) -1 else nowState.value.let { now ->
                (TimeMath.fraction(daily.elapsedNow(state, now, DayClock.startOfDay(now)), daily.targetMs) * 100f).toInt()
            }
        }
    }
    val total = TimeMath.compact(totalMin * 60_000L)
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(
            if (percent >= 0) stringResource(R.string.deck_today_goal, total, percent) else stringResource(R.string.deck_today, total),
            style = ChronoType.meta,
            color = if (percent >= 100) DialInk.sage else DialInk.name,
            maxLines = 1,
        )
        PendingMark(state)
    }
}

/** Small queue glyph with its count; the details live in Settings. */
@Composable
private fun PendingMark(state: WearState) {
    val pending = state.pendingActions.size
    if (pending == 0) return
    val label = pluralStringResource(R.plurals.pending_count, pending, pending)
    Row(
        Modifier.clearAndSetSemantics { contentDescription = label },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Icon(painterResource(R.drawable.ic_sync), contentDescription = null, tint = DialInk.ochre, modifier = Modifier.size(12.dp))
        Text("$pending", style = ChronoType.meta, color = DialInk.ochre, maxLines = 1)
    }
}

private class DoorLook(@param:DrawableRes val icon: Int, @param:StringRes val label: Int)

private fun lookOf(stop: DeckStop): DoorLook = when (stop) {
    DeckStop.Favorites -> DoorLook(R.drawable.ic_star, R.string.favorites)
    DeckStop.Projects -> DoorLook(R.drawable.ic_folder, R.string.projects_title)
    DeckStop.Tags -> DoorLook(R.drawable.ic_tag, R.string.tags_title)
    DeckStop.NewEntry -> DoorLook(R.drawable.ic_add, R.string.new_entry_button)
    DeckStop.More -> DoorLook(R.drawable.ic_more, R.string.deck_more)
    else -> DoorLook(R.drawable.ic_play, R.string.express_start)
}

/**
 * Anything that is not a clock: the 64 dp copper disk of «Inicio rápido» (one tap, no filters) or one of the doors.
 * At rest the four doors are also engraved on the inner rim, at 10, 2, 4 and 8.
 */
@Composable
private fun BoxScope.DoorFace(
    stop: DeckStop,
    atRest: Boolean,
    hasCatalog: Boolean,
    state: WearState,
    unit: Dp,
    haptics: ChronoHaptics,
    onStep: (Int) -> Unit,
    onStartFree: () -> Unit,
    onOpen: (DeckStop) -> Unit,
) {
    val accent = LocalChronoAccent.current
    val express = stop == DeckStop.Express
    val connect = stop == DeckStop.More && atRest && !hasCatalog && !state.isPaired
    val look = lookOf(stop)
    val title = stringResource(if (connect) R.string.pair_title else look.label)
    val nextLabel = stringResource(R.string.deck_next)
    val previousLabel = stringResource(R.string.deck_previous)

    Text(
        title,
        style = ChronoType.name,
        color = DialInk.ivory,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = Modifier.offset(y = unit * -55).widthIn(max = unit * 100).clearAndSetSemantics {},
    )
    Row(
        Modifier.offset(y = unit * -40),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        val subtitle = when {
            express -> stringResource(R.string.free_timer)
            stop == DeckStop.Favorites -> pluralStringResource(R.plurals.favorite_count, state.quickActivities.size, state.quickActivities.size)
            stop == DeckStop.Projects -> pluralStringResource(R.plurals.project_count, state.projects.size, state.projects.size)
            stop == DeckStop.Tags -> pluralStringResource(R.plurals.tag_count, state.tags.size, state.tags.size)
            else -> null
        }
        if (subtitle != null) Text(subtitle, style = ChronoType.meta, color = DialInk.name, maxLines = 1)
        if (!connect) PendingMark(state)
    }

    val actLabel = if (express) stringResource(R.string.express_start_free_a11y) else title
    DialMando(
        icon = if (connect) R.drawable.ic_settings else look.icon,
        label = actLabel,
        container = if (express) accent else DialInk.sage,
        content = if (express) LocalChronoOnAccent.current else DialInk.onSage,
        onClick = { if (express) { haptics.confirm(); onStartFree() } else { haptics.segment(); onOpen(stop) } },
        modifier = Modifier.offset(y = unit * 2).semantics {
            customActions = listOf(
                CustomAccessibilityAction(nextLabel) { onStep(1); true },
                CustomAccessibilityAction(previousLabel) { onStep(-1); true },
            )
        },
        touch = 64.dp,
        iconSize = 32.dp,
    )

    if (!atRest) return
    if (hasCatalog) {
        RimDoor(DeckStop.Favorites, stop, unit, -61, -36, onOpen)
        RimDoor(DeckStop.Projects, stop, unit, 61, -36, onOpen)
        RimDoor(DeckStop.Tags, stop, unit, 61, 36, onOpen)
        RimDoor(DeckStop.More, stop, unit, -61, 36, onOpen)
    } else {
        RimDoor(DeckStop.More, stop, unit, -61, 36, onOpen)
    }
    // «+ Nuevo» reaches the same selectors by touch; without a catalog the useful door is the connection.
    val connectDoor = !hasCatalog && !state.isPaired
    Box(
        Modifier
            .offset(y = unit * 60)
            .height(48.dp)
            .widthIn(min = 56.dp)
            .clip(CircleShape)
            .combinedClickable(interactionSource = null, indication = null) { onOpen(if (connectDoor) DeckStop.More else DeckStop.NewEntry) }
            .padding(horizontal = 6.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            stringResource(if (connectDoor) R.string.pair_button else R.string.new_entry_button),
            style = ChronoType.edge,
            color = accent,
            maxLines = 1,
        )
    }
}

/** One engraved door on the inner rim: 20 dp of ink inside a 48 dp target. */
@Composable
private fun BoxScope.RimDoor(door: DeckStop, current: DeckStop, unit: Dp, x: Int, y: Int, onOpen: (DeckStop) -> Unit) {
    val look = lookOf(door)
    DialMando(
        icon = look.icon,
        label = stringResource(look.label),
        container = Color.Transparent,
        content = if (door == current) LocalChronoAccent.current else DialInk.name,
        onClick = { onOpen(door) },
        modifier = Modifier.offset(x = unit * x, y = unit * y),
        iconSize = 20.dp,
    )
}
