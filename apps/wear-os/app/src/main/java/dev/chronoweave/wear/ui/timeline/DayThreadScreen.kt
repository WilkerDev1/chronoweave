package dev.chronoweave.wear.ui.timeline

import android.text.format.DateFormat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import androidx.wear.compose.material3.ScreenScaffold
import androidx.wear.compose.material3.Text
import dev.chronoweave.wear.R
import dev.chronoweave.wear.data.DayClock
import dev.chronoweave.wear.data.TimeMath
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.ui.components.DialInk
import dev.chronoweave.wear.ui.components.FixedScreenScrollInfo
import dev.chronoweave.wear.ui.components.InstrumentTimeText
import dev.chronoweave.wear.ui.components.LocalAmbient
import dev.chronoweave.wear.ui.components.activityColor
import dev.chronoweave.wear.ui.components.bezelSteps
import dev.chronoweave.wear.ui.components.rememberChronoHaptics
import dev.chronoweave.wear.ui.components.verticalSteps
import dev.chronoweave.wear.ui.theme.ChronoMotion
import dev.chronoweave.wear.ui.theme.ChronoType
import dev.chronoweave.wear.ui.theme.LocalChronoAccent
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import java.util.Date
import kotlin.math.abs

private val TotalStyle = ChronoType.elapsedHero
private val SpanStyle = ChronoType.rowTimer.copy(fontSize = 19.sp, lineHeight = 23.sp)
private val MinuteStyle = ChronoType.elapsedHero.copy(fontSize = 26.sp, lineHeight = 30.sp)
private val NameStyle = ChronoType.name.copy(fontWeight = FontWeight.SemiBold)

/**
 * Page 2 · «El hilo del día». The copper tip that counts seconds on the Deck walks the hours here: the whole rim is
 * the account's local day, the bezel (or a vertical swipe) goes back from Now event by event, and a tap on the
 * centre switches to a one-minute scrub. It only reads: nothing on this page starts, stops or edits a clock.
 */
@Composable
fun DayThreadScreen(state: WearState, isActivePage: Boolean) {
    val haptics = rememberChronoHaptics()
    val unit: Dp = (LocalConfiguration.current.screenWidthDp / 192f).dp
    val minuteClock = rememberMinuteClock(isActivePage)
    val nowMs = minuteClock.value

    // Lanes and events are sorted off the main thread; the previous picture stays until the next one is ready.
    val timeline by produceState<DayTimeline?>(null, state.hilo, state.activeTimers, state.pendingActions, nowMs) {
        value = withContext(Dispatchers.Default) {
            val day = state.hilo?.takeIf { it.isCurrent(nowMs) } ?: DayTimeline.blankDay(nowMs)
            DayTimeline.of(day, state.activeTimers, state.pendingActions, nowMs)
        }
    }
    val shown = timeline
    val missing = state.hilo?.isCurrent(nowMs) != true

    var cursor by remember { mutableStateOf<DayCursor>(DayCursor.Now) }
    var fine by remember { mutableStateOf(false) }
    val last = remember { arrayOfNulls<DayTimeline>(1) }
    LaunchedEffect(shown) {
        if (shown != null) {
            cursor = DayTimeline.relocate(last[0], shown, cursor)
            last[0] = shown
        }
    }
    LaunchedEffect(isActivePage) { if (!isActivePage) { cursor = DayCursor.Now; fine = false } }

    val nowMin = shown?.minuteAt(nowMs) ?: 0
    val bound = remember { booleanArrayOf(false) }
    val onStep: (Int) -> Unit = { steps ->
        if (shown != null) {
            val direction = if (steps > 0) 1 else -1
            var at = cursor
            for (i in 0 until abs(steps)) at = shown.step(at, direction, fine, nowMin) ?: break
            if (at == cursor) {
                if (!bound[0]) haptics.reject()
                bound[0] = true
            } else {
                bound[0] = false
                if (at == DayCursor.Now) haptics.segment() else haptics.tick()
                cursor = at
            }
        }
    }
    val recentre = { cursor = DayCursor.Now; fine = false; bound[0] = false; haptics.segment() }
    val toggleMode = {
        fine = !fine
        // The minute keeps its place when the mode changes.
        if (fine && cursor is DayCursor.Event) cursor = DayCursor.Minute(shown?.minuteOf(cursor, nowMin) ?: nowMin)
        haptics.segment()
    }

    ScreenScaffold(scrollInfoProvider = FixedScreenScrollInfo, timeText = { InstrumentTimeText(unit * 23) }) { _ ->
        Box(
            Modifier
                .fillMaxSize()
                .verticalSteps(enabled = isActivePage, onStep = onStep)
                .bezelSteps(enabled = isActivePage, haptics = false, onStep = onStep),
            contentAlignment = Alignment.Center,
        ) {
            if (shown == null) return@Box
            val selected = (cursor as? DayCursor.Event)?.let { shown.events.getOrNull(it.index)?.band } ?: -1
            DayCrown(shown, nowMin, shown.minuteOf(cursor, nowMin), selected)
            if (cursor == DayCursor.Now && !fine) {
                RestingCentre(state, shown, missing, nowMs, unit, onStep, toggleMode)
            } else {
                SelectionCentre(shown, cursor, nowMin, fine, unit, onStep, toggleMode, recentre)
                NowButton(unit, recentre)
            }
        }
    }
}

/** Wall clock rounded to the minute: one wakeup per minute, only while the page is shown and the watch is awake. */
@Composable
private fun rememberMinuteClock(active: Boolean): State<Long> {
    val clock = remember { mutableLongStateOf(System.currentTimeMillis().let { it - it % 60_000L }) }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val ambient = LocalAmbient.current.isAmbient
    LaunchedEffect(active, ambient) {
        if (!active || ambient) return@LaunchedEffect
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            while (true) {
                val t = System.currentTimeMillis()
                clock.longValue = t - t % 60_000L
                delay(60_000L - t % 60_000L)
            }
        }
    }
    return clock
}

@Composable
private fun DayCrown(timeline: DayTimeline, nowMin: Int, tipMin: Int, selected: Int) {
    val tip = animateFloatAsState(timeline.angleOf(tipMin.toFloat()), ChronoMotion.select(), label = "dayTip")
    val copper = LocalChronoAccent.current.toArgb()
    val engraved = remember { DialInk.engraving.toArgb() }
    val ivory = remember { DialInk.ivory.toArgb() }
    val sage = remember { DialInk.sage.toArgb() }
    val nowDeg = timeline.angleOf(nowMin.toFloat())
    val cache = remember(timeline) { DayPainterCache(timeline, engraved, ivory, sage) }
    Canvas(Modifier.fillMaxSize()) {
        val painter = cache.at(size.minDimension)
        val at = tip.value
        drawIntoCanvas { painter.draw(it.nativeCanvas, nowDeg, at, copper, selected) }
    }
}

private class DayPainterCache(private val timeline: DayTimeline, private val engraved: Int, private val ivory: Int, private val sage: Int) {
    private var painter: DayDialPainter? = null
    private var diameter = 0f

    fun at(diameterPx: Float): DayDialPainter {
        painter?.let { if (diameter == diameterPx) return it }
        diameter = diameterPx
        return DayDialPainter(diameterPx, timeline, { activityColor(it).toArgb() }, engraved, ivory, sage).also { painter = it }
    }
}

/** «Hoy», the total and the marks; below, what the picture cannot vouch for. */
@Composable
private fun BoxScope.RestingCentre(
    state: WearState,
    timeline: DayTimeline,
    missing: Boolean,
    nowMs: Long,
    unit: Dp,
    onStep: (Int) -> Unit,
    onToggleMode: () -> Unit,
) {
    val context = LocalContext.current
    val total = TimeMath.compact(remember(state, nowMs) { state.todayTotalSince(System.currentTimeMillis(), DayClock.startOfDay(nowMs)) })
    val today = stringResource(R.string.goal_today)
    val marks = pluralStringResource(R.plurals.mark_count, timeline.markCount, timeline.markCount)
    val pending = state.pendingActions.size
    val queue = if (pending > 0) pluralStringResource(R.plurals.pending_count, pending, pending) else null
    val syncedAt = if (missing) state.lastSyncEpochMs else timeline.day.asOfMs + timeline.day.skewMs
    val synced = if (syncedAt <= 0L) {
        stringResource(R.string.sync_never)
    } else {
        stringResource(R.string.thread_synced_at, remember(syncedAt) { DateFormat.getTimeFormat(context).format(Date(syncedAt)) })
    }
    val note = when (if (missing) DayStatus.MISSING else timeline.status(nowMs)) {
        DayStatus.MISSING -> synced
        DayStatus.EMPTY -> stringResource(R.string.thread_empty)
        DayStatus.PARTIAL -> stringResource(R.string.thread_partial)
        DayStatus.DATED -> synced
        DayStatus.COMPLETE -> null
    }
    CentreColumn(unit) {
        Line(today, NameStyle, unit)
        Text(total, style = TotalStyle, color = DialInk.ivory, maxLines = 1)
        Line(listOfNotNull(marks, queue).joinToString(" · "), ChronoType.meta, unit)
        if (note != null) Line(note, ChronoType.meta, unit, lines = 2)
    }
    CentreTarget(
        unit = unit,
        description = listOfNotNull(stringResource(R.string.thread_title), today, total, marks, queue, note).joinToString(", "),
        fine = false,
        onStep = onStep,
        onToggleMode = onToggleMode,
        onNow = null,
    )
}

/** The event or minute under the tip. */
@Composable
private fun BoxScope.SelectionCentre(
    timeline: DayTimeline,
    cursor: DayCursor,
    nowMin: Int,
    fine: Boolean,
    unit: Dp,
    onStep: (Int) -> Unit,
    onToggleMode: () -> Unit,
    onNow: () -> Unit,
) {
    val minute = timeline.minuteOf(cursor, nowMin)
    val event = (cursor as? DayCursor.Event)?.let { timeline.events.getOrNull(it.index) }
    val markLabel = stringResource(R.string.thread_mark)
    val notRecorded = stringResource(R.string.thread_gap)
    val noData = stringResource(R.string.thread_no_data)
    val notSent = stringResource(R.string.thread_mark_pending)
    val view = remember(timeline, cursor, minute, fine) {
        selectionText(timeline, event, minute, markLabel, notRecorded, noData, notSent)
    }
    CentreColumn(unit) {
        Line(view.overline, ChronoType.meta, unit, color = if (view.isMark) DialInk.sage else DialInk.name)
        Text(view.main, style = if (event?.kind == DayEventKind.START) SpanStyle else MinuteStyle, color = DialInk.ivory, maxLines = 1, softWrap = false)
        Line(view.name, NameStyle, unit, color = DialInk.ivory)
        if (view.detail != null) Line(view.detail, ChronoType.meta, unit)
    }
    CentreTarget(
        unit = unit,
        description = listOfNotNull(view.name, view.overline, view.main, view.detail).joinToString(", "),
        fine = fine,
        onStep = onStep,
        onToggleMode = onToggleMode,
        onNow = onNow,
    )
}

private class SelectionText(val overline: String, val main: String, val name: String, val detail: String?, val isMark: Boolean)

private fun selectionText(
    t: DayTimeline,
    event: DayEvent?,
    minute: Int,
    mark: String,
    notRecorded: String,
    noData: String,
    notSent: String,
): SelectionText {
    val extra = t.hiddenOverlapAt(minute).let { if (it > 0) "+$it" else null }
    val band = event?.band?.let { t.bands.getOrNull(it) }
    if (event != null && event.kind == DayEventKind.START && band != null) {
        val marks = t.marksIn(band.index)
        return SelectionText(
            overline = listOfNotNull(TimeMath.compact(band.durationMin * 60_000L), extra).joinToString(" · "),
            main = "${t.label(band.startMin)}–${t.label(band.endMin)}",
            name = band.name,
            detail = if (marks > 0) "◆ $marks" else null,
            isMark = false,
        )
    }
    if (event != null) {
        return SelectionText(
            overline = "◆ $mark",
            main = t.label(minute),
            name = band?.name ?: notSent,
            detail = band?.let { "+" + TimeMath.compact((minute - it.startMin).coerceAtLeast(0) * 60_000L) },
            isMark = true,
        )
    }
    val here = t.bandsAt(minute)
    val gap = if (t.gapAt(minute) == GapMeaning.NO_DATA) noData else notRecorded
    return SelectionText(
        overline = "±1 min",
        main = t.label(minute),
        name = if (here.isEmpty()) gap else here.take(2).joinToString(" + ") { it.name },
        detail = extra,
        isMark = false,
    )
}

@Composable
private fun BoxScope.CentreColumn(unit: Dp, content: @Composable () -> Unit) {
    Column(
        Modifier.offset(y = unit * -10).clearAndSetSemantics {},
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(1.dp),
    ) { content() }
}

@Composable
private fun Line(
    text: String,
    style: TextStyle,
    unit: Dp,
    lines: Int = 1,
    color: androidx.compose.ui.graphics.Color = DialInk.name,
) {
    Text(
        text,
        style = style,
        color = color,
        textAlign = TextAlign.Center,
        maxLines = lines,
        overflow = TextOverflow.Ellipsis,
        modifier = Modifier.widthIn(max = unit * 122),
    )
}

/** One target over the whole centre: tap switches events / 1 min; TalkBack walks the same sequence with actions. */
@Composable
private fun BoxScope.CentreTarget(
    unit: Dp,
    description: String,
    fine: Boolean,
    onStep: (Int) -> Unit,
    onToggleMode: () -> Unit,
    onNow: (() -> Unit)?,
) {
    val previous = stringResource(R.string.deck_previous)
    val next = stringResource(R.string.deck_next)
    val now = stringResource(R.string.thread_now)
    val mode = stringResource(if (fine) R.string.thread_mode_minutes else R.string.thread_mode_events)
    val other = stringResource(if (fine) R.string.thread_mode_events else R.string.thread_mode_minutes)
    Box(
        Modifier
            .offset(y = unit * -12)
            .size(width = unit * 124, height = unit * 72)
            .clickable(interactionSource = null, indication = null, onClickLabel = other, role = Role.Button, onClick = onToggleMode)
            .semantics {
                contentDescription = description
                stateDescription = mode
                // Only what the user is walking through is announced, never the minute going by.
                if (onNow != null) liveRegion = LiveRegionMode.Polite
                customActions = buildList {
                    add(CustomAccessibilityAction(previous) { onStep(-1); true })
                    add(CustomAccessibilityAction(next) { onStep(1); true })
                    if (onNow != null) add(CustomAccessibilityAction(now) { onNow(); true })
                }
            },
    )
}

@Composable
private fun BoxScope.NowButton(unit: Dp, onClick: () -> Unit) {
    Box(
        Modifier
            .offset(y = unit * 50)
            .size(width = unit * 72, height = 48.dp)
            .clickable(interactionSource = null, indication = null, role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Text(stringResource(R.string.thread_now), style = ChronoType.edge, color = LocalChronoAccent.current, maxLines = 1)
    }
}
