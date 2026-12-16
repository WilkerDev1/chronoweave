package dev.chronoweave.wear.ui.dial

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.graphics.nativeCanvas
import dev.chronoweave.wear.data.EmojiIcon
import dev.chronoweave.wear.ui.components.rememberChronoHaptics
import dev.chronoweave.wear.ui.theme.ChronoMotion
import dev.chronoweave.wear.ui.theme.LocalChronoAccent
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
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
import dev.chronoweave.wear.ui.components.FixedScreenScrollInfo
import dev.chronoweave.wear.ui.components.activityColor
import dev.chronoweave.wear.ui.components.bezelSteps
import dev.chronoweave.wear.ui.theme.ChronoType
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.hypot
import kotlin.math.sin

private val DialEmojiStyle = ChronoType.name.copy(fontSize = 26.sp, lineHeight = 30.sp)
private val DialTitleStyle = ChronoType.name.copy(fontSize = 20.sp, lineHeight = 24.sp, fontWeight = FontWeight.SemiBold)

private data class DialNodeVisual(
    val cosA: Float,
    val sinA: Float,
    val emoji: String?,
    val color: Color,
    val isActive: Boolean,
)

/** Quick focus-block presets (null = free running). */
val FOCUS_PRESETS_MIN: List<Int?> = listOf(null, 15, 25, 45, 60, 90)

/*
 * Visible rim arcs. The top wedge sits under TimeText and the bottom wedge under the full-height EdgeButton (on a
 * 454 px round screen its top edge meets the rim about 59 deg either side of 6 o'clock), so nodes placed there were
 * hidden: with 4 favorites, node 0 was under the clock and node 2 under "Start", invisible even when selected.
 * Nodes are spread evenly along the two visible arcs instead, clockwise from the upper right.
 */
private const val TOP_GAP_DEG = 22f
private const val BOTTOM_GAP_START_DEG = 120f
private const val BOTTOM_GAP_END_DEG = 240f
private const val ARC_DEG = BOTTOM_GAP_START_DEG - TOP_GAP_DEG // each side: 98 deg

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
 * Radial Quick-Start Dial for the rotating bezel: pinned favorites sit as nodes on the watch rim; each detent
 * moves the highlight, the centre shows the highlighted activity big, the chip picks a focus block, and the
 * centre tap or EdgeButton starts it — without stopping any other running clock.
 */
@Composable
fun RadialDialScreen(
    state: WearState,
    onStart: (activityId: String, focusTargetMs: Long?) -> Unit,
    onOpenActive: (timerId: String) -> Unit,
) {
    val favorites = state.quickActivities
    val colors = MaterialTheme.colorScheme
    val haptic = rememberChronoHaptics()
    val accent = LocalChronoAccent.current
    var index by rememberSaveable { mutableIntStateOf(0) }
    var preset by rememberSaveable { mutableIntStateOf(0) }
    val n = favorites.size
    if (index >= n) index = 0
    val selected = favorites.getOrNull(index)
    val activeTimer = selected?.let { fav -> state.activeTimers.firstOrNull { it.quickActivityId == fav.id } }

    // The highlight ring travels along the rim to the selected node with a spring (shortest way round), instead of
    // jumping; it settles and stops — no idle animation. Snaps under reduced motion.
    // Read inside Canvas (Draw phase only) so the 60fps spring never recomposes RadialDialScreen.
    var ringTarget by remember { mutableFloatStateOf(nodeAngleDeg(index, n)) }
    LaunchedEffect(index, n) {
        val goal = nodeAngleDeg(index, n)
        val delta = ((goal - ringTarget) % 360f + 540f) % 360f - 180f
        ringTarget += delta
    }
    val ringAngleState = animateFloatAsState(ringTarget, ChronoMotion.arc(), label = "dialRing")
    val nodeVisuals = remember(favorites, state.activeTimers) {
        val activeIds = state.activeTimers.mapNotNull { it.quickActivityId }.toSet()
        favorites.mapIndexed { i, fav ->
            val rad = (nodeAngleDeg(i, favorites.size) - 90f) * PI.toFloat() / 180f
            DialNodeVisual(
                cosA = cos(rad),
                sinA = sin(rad),
                emoji = EmojiIcon.displayable(fav.icon),
                color = activityColor(fav.colorHex),
                isActive = fav.id in activeIds,
            )
        }
    }
    val emojiPaint = remember {
        android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG).apply { textAlign = android.graphics.Paint.Align.CENTER }
    }

    fun launch() {
        val fav = selected ?: return
        if (activeTimer != null) {
            onOpenActive(activeTimer.id)
        } else {
            haptic.confirm()
            onStart(fav.id, FOCUS_PRESETS_MIN[preset]?.let { it * 60_000L })
        }
    }

    ScreenScaffold(
        // Not ScrollInfoProvider(rememberScrollState()): that reports lastItemOffset = 0 and hides the EdgeButton.
        scrollInfoProvider = FixedScreenScrollInfo,
        edgeButton = {
            EdgeButton(
                onClick = ::launch,
                enabled = selected != null,
                buttonSize = EdgeButtonSize.Small,
                colors = ButtonDefaults.buttonColors(containerColor = colors.secondary, contentColor = colors.onSecondary),
            ) {
                Text(stringResource(if (activeTimer != null) R.string.action_open else R.string.action_start))
            }
        },
    ) { _ ->
        Box(
            Modifier
                .fillMaxSize()
                .bezelSteps(enabled = n > 1) { steps -> index = ((index + steps) % n + n) % n }
                .semantics { contentDescription = selected?.title ?: "" },
            contentAlignment = Alignment.Center,
        ) {
            Canvas(
                Modifier
                    .fillMaxSize()
                    .pointerInput(n) {
                        detectTapGestures { pos ->
                            val c = Offset(size.width / 2f, size.height / 2f)
                            val dx = pos.x - c.x
                            val dy = pos.y - c.y
                            val radius = size.width / 2f
                            if (hypot(dx, dy) > radius * 0.62f && n > 0) {
                                val deg = ((atan2(dx, -dy) * 180f / PI.toFloat()) + 360f) % 360f
                                val hit = nearestNode(deg, n)
                                if (hit != index) {
                                    haptic.segment()
                                    index = hit
                                }
                            }
                        }
                    },
            ) {
                val center = Offset(size.width / 2f, size.height / 2f)
                val rimRadius = size.minDimension / 2f - 14.dp.toPx()
                val stroke1 = Stroke(1.dp.toPx())
                drawCircle(colors.outlineVariant, radius = rimRadius, center = center, style = stroke1)
                if (n > 0) {
                    val ringRad = (ringAngleState.value - 90f) * PI.toFloat() / 180f
                    val ringPos = Offset(center.x + rimRadius * cos(ringRad), center.y + rimRadius * sin(ringRad))
                    drawCircle(accent, radius = 13.dp.toPx(), center = ringPos, style = Stroke(2.dp.toPx()))
                }
                val selEmojiPx = 18.dp.toPx()
                val normEmojiPx = 14.dp.toPx()
                val selDotPx = 7.dp.toPx()
                val normDotPx = 5.dp.toPx()
                val activeRingPx = 10.dp.toPx()
                for (i in nodeVisuals.indices) {
                    val node = nodeVisuals[i]
                    val p = Offset(center.x + rimRadius * node.cosA, center.y + rimRadius * node.sinA)
                    val isSel = i == index
                    if (node.emoji != null) {
                        // Emoji marks render crisply at node size; no colored backdrop on OLED black.
                        emojiPaint.textSize = if (isSel) selEmojiPx else normEmojiPx
                        val fm = emojiPaint.fontMetrics
                        drawContext.canvas.nativeCanvas.drawText(node.emoji, p.x, p.y - (fm.ascent + fm.descent) / 2f, emojiPaint)
                    } else {
                        drawCircle(node.color, radius = if (isSel) selDotPx else normDotPx, center = p)
                    }
                    if (node.isActive && !isSel) drawCircle(accent, radius = activeRingPx, center = p, style = stroke1)
                }
            }
            Column(
                modifier = Modifier.padding(horizontal = 36.dp).padding(bottom = 24.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.Center,
            ) {
                if (selected == null) {
                    Text(stringResource(R.string.favorites), style = ChronoType.name, color = colors.onSurfaceVariant)
                } else {
                    nodeVisuals.getOrNull(index)?.emoji?.let { emoji ->
                        Text(emoji, style = DialEmojiStyle, maxLines = 1)
                    }
                    Text(
                        text = selected.title,
                        style = DialTitleStyle,
                        color = colors.onSurface,
                        textAlign = TextAlign.Center,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.pointerInput(selected.id) { detectTapGestures { launch() } },
                    )
                    Text(
                        if (activeTimer != null) stringResource(R.string.already_active) else "${index + 1}/$n",
                        style = ChronoType.meta,
                        color = if (activeTimer != null) accent else colors.onSurfaceVariant,
                    )
                    Spacer(Modifier.height(6.dp))
                    if (activeTimer == null) {
                        val label = FOCUS_PRESETS_MIN[preset]?.let { stringResource(R.string.focus_minutes, it) } ?: stringResource(R.string.focus_free)
                        CompactButton(
                            onClick = { preset = (preset + 1) % FOCUS_PRESETS_MIN.size; haptic.segment() },
                            label = { Text("${stringResource(R.string.focus_block)} · $label", style = ChronoType.meta) },
                            colors = ButtonDefaults.filledTonalButtonColors(),
                        )
                    }
                }
            }
        }
    }
}
