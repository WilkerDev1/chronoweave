package dev.chronoweave.wear.ui.dial

import androidx.compose.animation.core.Animatable
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.wear.compose.material3.ButtonDefaults
import androidx.wear.compose.material3.CompactButton
import androidx.wear.compose.material3.EdgeButton
import androidx.wear.compose.material3.EdgeButtonSize
import androidx.wear.compose.material3.MaterialTheme
import androidx.wear.compose.material3.ScreenScaffold
import androidx.wear.compose.material3.Text
import dev.chronoweave.wear.R
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.data.WearTimer
import dev.chronoweave.wear.ui.components.DialInk
import dev.chronoweave.wear.ui.components.DialType
import dev.chronoweave.wear.ui.components.FixedScreenScrollInfo
import dev.chronoweave.wear.ui.components.activityColor
import dev.chronoweave.wear.ui.components.bezelSteps
import dev.chronoweave.wear.ui.components.rememberChronoHaptics
import dev.chronoweave.wear.ui.components.verticalSteps
import dev.chronoweave.wear.ui.theme.ChronoMotion
import dev.chronoweave.wear.ui.theme.ChronoType
import dev.chronoweave.wear.ui.theme.LocalChronoAccent
import dev.chronoweave.wear.ui.theme.LocalChronoOnAccent
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.atan2
import kotlin.math.hypot

private val DialMarkStyle = ChronoType.name.copy(fontSize = 24.sp, lineHeight = 28.sp)
private val DialTitleStyle = ChronoType.name.copy(fontSize = 18.sp, lineHeight = 21.sp, fontWeight = FontWeight.SemiBold)

/** Quick focus-block presets (null = free running). */
val FOCUS_PRESETS_MIN: List<Int?> = listOf(null, 15, 25, 45, 60, 90)

/*
 * Visible rim arcs. The top wedge sits under TimeText and the bottom wedge under the EdgeButton, so a node placed
 * there would be hidden: nodes are spread evenly along the two visible arcs instead, clockwise from the upper right.
 */
private const val TOP_GAP_DEG = 22f
private const val BOTTOM_GAP_START_DEG = 120f
private const val BOTTOM_GAP_END_DEG = 240f
private const val ARC_DEG = BOTTOM_GAP_START_DEG - TOP_GAP_DEG // each side: 98 deg

/** Touches closer to the centre than this belong to it; the rest pick the nearest sector. */
private const val SECTOR_FROM = 0.64f

/** Angle (degrees, 0 = 12 o'clock, clockwise) of node [i] of [n] on the visible rim arcs. */
fun nodeAngleDeg(i: Int, n: Int): Float {
    if (n <= 0) return 0f
    val p = (i + 0.5f) * (2 * ARC_DEG) / n
    return if (p < ARC_DEG) TOP_GAP_DEG + p else BOTTOM_GAP_END_DEG + (p - ARC_DEG)
}

/** Nearest node to a touch angle (degrees, 0 = 12 o'clock, clockwise). */
fun nearestNode(angleDeg: Float, n: Int): Int {
    if (n <= 0) return 0
    val a = (angleDeg % 360f + 360f) % 360f
    return (0 until n).minBy { i ->
        val d = abs(nodeAngleDeg(i, n) - a) % 360f
        minOf(d, 360f - d)
    }
}

/**
 * One gesture to choose, another to act. Favorites, projects or tags rest on the two free arcs of the rim, six at a
 * time; the bezel (or a vertical swipe) widens the next one into a double index and a tap on a sector only selects it.
 *
 * - [assigning] null: the edge starts a clock with the chosen filter («▶ Iniciar») or opens the one it already has.
 * - [assigning] set: the same dial classifies that entry («Asignar» / «Quitar») and never creates one.
 */
@Composable
fun RadialDialScreen(
    state: WearState,
    kind: SelectorKind,
    onStart: (id: String, focusTargetMs: Long?) -> Unit,
    onOpenActive: (timerId: String) -> Unit,
    assigning: WearTimer? = null,
    onAssign: (id: String, add: Boolean) -> Unit = { _, _ -> },
) {
    val nodes = remember(kind, state.quickActivities, state.projects, state.tags, state.activeTimers, assigning?.projectId, assigning?.tagIds) {
        Selector.nodes(kind, state, assigning)
    }
    val n = nodes.size
    val haptic = rememberChronoHaptics()
    val accent = LocalChronoAccent.current
    val ink = if (assigning != null) DialInk.sage else accent
    var index by rememberSaveable(kind) { mutableIntStateOf(Selector.startIndex(nodes)) }
    var first by rememberSaveable(kind) { mutableIntStateOf(Selector.slide(0, index, n)) }
    var preset by rememberSaveable { mutableIntStateOf(0) }
    if (index >= n) index = 0
    val windowStart = Selector.slide(first, index, n)
    SideEffect { first = windowStart }
    val selected = nodes.getOrNull(index)

    val onStep: (Int) -> Unit = { steps ->
        if (n > 1) {
            index = (index + steps).mod(n)
            haptic.segment()
        }
    }
    fun act() {
        val node = selected ?: return
        when {
            assigning != null -> { haptic.confirm(); onAssign(node.id, !node.isCurrent) }
            node.activeTimerId != null -> { haptic.segment(); onOpenActive(node.activeTimerId) }
            else -> { haptic.confirm(); onStart(node.id, FOCUS_PRESETS_MIN[preset]?.let { it * 60_000L }) }
        }
    }

    ScreenScaffold(
        // Not ScrollInfoProvider(rememberScrollState()): that reports lastItemOffset = 0 and hides the EdgeButton.
        scrollInfoProvider = FixedScreenScrollInfo,
        edgeButton = {
            val label = when {
                assigning != null && selected?.isCurrent == true -> R.string.action_remove
                assigning != null -> R.string.action_assign
                selected?.activeTimerId != null -> R.string.action_see_clock
                else -> R.string.action_start
            }
            EdgeButton(
                onClick = ::act,
                enabled = selected != null,
                buttonSize = EdgeButtonSize.ExtraSmall,
                colors = when {
                    selected?.isCurrent == true || selected?.activeTimerId != null -> ButtonDefaults.filledTonalButtonColors()
                    assigning != null -> ButtonDefaults.buttonColors(containerColor = DialInk.sage, contentColor = DialInk.onSage)
                    else -> ButtonDefaults.buttonColors(containerColor = accent, contentColor = LocalChronoOnAccent.current)
                },
            ) { Text(stringResource(label), style = ChronoType.edge, maxLines = 1) }
        },
    ) { _ ->
        Box(
            Modifier
                .fillMaxSize()
                .verticalSteps(enabled = n > 1, onStep = onStep)
                .bezelSteps(enabled = n > 1, haptics = false, onStep = onStep),
            contentAlignment = Alignment.Center,
        ) {
            SelectorRim(nodes, kind, windowStart, index, ink, onPick = { hit -> if (hit != index) { haptic.segment(); index = hit } })
            DialType {
                SelectorCentre(kind, selected, index, n, state, assigning, onStep) {
                    if (assigning == null && selected != null && selected.activeTimerId == null) {
                        val label = FOCUS_PRESETS_MIN[preset]?.let { stringResource(R.string.focus_minutes, it) } ?: stringResource(R.string.focus_free)
                        CompactButton(
                            onClick = { preset = (preset + 1) % FOCUS_PRESETS_MIN.size; haptic.segment() },
                            label = { Text("${stringResource(R.string.focus_block)} · $label", style = ChronoType.meta, maxLines = 1) },
                            colors = ButtonDefaults.filledTonalButtonColors(),
                        )
                    }
                }
            }
        }
    }
}

/** The engraved rim: painter rebuilt per window and size, the widening read only while drawing. */
@Composable
private fun SelectorRim(nodes: List<SelectorNode>, kind: SelectorKind, first: Int, index: Int, ink: Color, onPick: (Int) -> Unit) {
    val window = remember(nodes, first) { nodes.subList(first, minOf(nodes.size, first + Selector.WINDOW)).toList() }
    val position = remember { Animatable(index.toFloat()) }
    val spec = ChronoMotion.select<Float>()
    LaunchedEffect(index) {
        // Going round from the last node to the first is a jump, not a sweep across the whole rim.
        if (abs(position.value - index) > 1.5f) position.snapTo(index.toFloat()) else position.animateTo(index.toFloat(), spec)
    }
    val painter = remember(window, first, kind) { arrayOfNulls<SelectorPainter>(1) }
    val argb = ink.toArgb()
    val latestPick by rememberUpdatedState(onPick)
    Canvas(
        Modifier
            .fillMaxSize()
            .pointerInput(window.size, first) {
                detectTapGestures { pos ->
                    val dx = pos.x - size.width / 2f
                    val dy = pos.y - size.height / 2f
                    if (window.isNotEmpty() && hypot(dx, dy) > size.width / 2f * SECTOR_FROM) {
                        latestPick(first + nearestNode((atan2(dx, -dy) * 180f / PI.toFloat() + 360f) % 360f, window.size))
                    }
                }
            },
    ) {
        val ready = painter[0]?.takeIf { it.fits(size.minDimension) } ?: SelectorPainter(
            diameter = size.minDimension,
            first = first,
            nodes = window,
            inkOf = { activityColor(it.colorHex).toArgb() },
            fallbackMark = if (kind == SelectorKind.TAGS) "#" else null,
            engraved = DialInk.engraving.toArgb(),
            active = DialInk.sage.toArgb(),
        ).also { painter[0] = it }
        val at = position.value
        drawIntoCanvas { ready.draw(it.nativeCanvas, at, argb) }
    }
}

@Composable
private fun SelectorCentre(
    kind: SelectorKind,
    selected: SelectorNode?,
    index: Int,
    count: Int,
    state: WearState,
    assigning: WearTimer?,
    onStep: (Int) -> Unit,
    options: @Composable () -> Unit,
) {
    val unit = LocalConfiguration.current.screenWidthDp / 192f
    val nextLabel = stringResource(R.string.deck_next)
    val previousLabel = stringResource(R.string.deck_previous)
    val position = stringResource(R.string.goal_position, index + 1, count)
    val line = when {
        selected == null -> null
        selected.activeTimerId != null -> stringResource(R.string.already_active)
        assigning != null && kind == SelectorKind.PROJECTS -> {
            // Preview of the change before it is saved: «Sin proyecto → Diseño».
            val none = stringResource(R.string.classify_none)
            val now = if (assigning.isScopeKnown) state.project(assigning.projectId)?.name ?: none else stringResource(R.string.classify_unknown)
            stringResource(R.string.assign_change, now, if (selected.isCurrent) none else selected.title)
        }
        assigning != null && selected.isCurrent -> stringResource(R.string.assign_tag_on)
        else -> null
    }
    Column(
        Modifier.widthIn(max = (118 * unit).dp).padding(bottom = 22.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        if (selected == null) {
            Text(
                stringResource(
                    when (kind) {
                        SelectorKind.FAVORITES -> R.string.pomo_no_favorites
                        SelectorKind.PROJECTS -> R.string.projects_empty
                        SelectorKind.TAGS -> R.string.tags_empty
                    },
                ),
                style = ChronoType.name, color = DialInk.name, textAlign = TextAlign.Center,
            )
            return@Column
        }
        Column(
            Modifier.semantics(mergeDescendants = true) {
                liveRegion = LiveRegionMode.Polite
                contentDescription = listOfNotNull(selected.title, position, line).joinToString(", ")
                customActions = listOf(
                    CustomAccessibilityAction(nextLabel) { onStep(1); true },
                    CustomAccessibilityAction(previousLabel) { onStep(-1); true },
                )
            },
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            val mark = selected.emoji ?: if (kind == SelectorKind.TAGS) "#" else null
            if (mark != null) {
                Text(mark, style = DialMarkStyle, color = if (selected.emoji == null) activityColor(selected.colorHex) else Color.Unspecified, maxLines = 1)
            }
            Text(
                selected.title, style = DialTitleStyle, color = DialInk.ivory,
                textAlign = TextAlign.Center, maxLines = 2, overflow = TextOverflow.Ellipsis,
            )
            Text(
                if (line == null || assigning != null && kind == SelectorKind.PROJECTS) position else "$position · $line",
                style = ChronoType.meta, color = DialInk.name, maxLines = 1,
            )
            if (line != null && assigning != null && kind == SelectorKind.PROJECTS) {
                Text(line, style = ChronoType.meta, color = DialInk.sage, textAlign = TextAlign.Center, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
        }
        options()
    }
}
