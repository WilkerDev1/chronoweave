package dev.chronoweave.wear.ui.components

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import dev.chronoweave.wear.ui.theme.ChronoMotion
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.sin

/**
 * The round edge of the watch as a dial: sixty ticks, every fifth one longer, lit up to the current value with a
 * solid dot at the head (DESIGN_WEAR: 0dp glow on pure black). Positive [fraction] fills clockwise from 12 o'clock,
 * negative counter-clockwise (used by the bezel time scrubber for "-5m").
 *
 * The value settles with a critically damped spring when the target changes (bezel step, goal switch, new
 * Pomodoro phase) — never an infinite animation, and a snap under reduced motion. In ambient mode it draws only the
 * lit ticks, thin and static (no unlit ticks, no dot, no motion) to respect burn-in and battery.
 */
@Composable
fun PerimeterArc(
    fraction: Float,
    color: Color,
    modifier: Modifier = Modifier,
    trackColor: Color? = null,
    tickLength: Dp = 6.dp,
    edgeInset: Dp = 3.dp,
    animate: Boolean = true,
    /** Degrees left open at 12 o'clock so the curved TimeText never sits on the ring (0 = closed circle). */
    topGapDeg: Float = 0f,
) {
    val ambient = LocalAmbient.current.isAmbient
    val target = fraction.coerceIn(-1f, 1f)
    val animatedState = if (animate && !ambient) {
        animateFloatAsState(target, ChronoMotion.arc(), label = "perimeterArc")
    } else {
        null
    }
    PerimeterArc(
        fractionProvider = { animatedState?.value ?: target },
        colorProvider = { color },
        modifier = modifier,
        trackColor = trackColor,
        tickLength = tickLength,
        edgeInset = edgeInset,
        topGapDeg = topGapDeg,
    )
}

/**
 * Draw-phase overload of [PerimeterArc]: [fractionProvider] and [colorProvider] are read strictly inside
 * [Canvas] during the Draw phase so ticking clocks, Pomodoro countdowns and color transitions never trigger
 * Compose recomposition. The unit vector of every tick is computed once per gap; drawing only scales them, so a
 * frame allocates nothing.
 */
@Composable
fun PerimeterArc(
    fractionProvider: () -> Float,
    colorProvider: () -> Color,
    modifier: Modifier = Modifier,
    trackColor: Color? = null,
    tickLength: Dp = 6.dp,
    edgeInset: Dp = 3.dp,
    topGapDeg: Float = 0f,
) {
    val ambient = LocalAmbient.current.isAmbient
    val ticks = remember(topGapDeg) { PerimeterTicks(topGapDeg) }
    Canvas(modifier.fillMaxSize()) {
        val shown = fractionProvider().coerceIn(-1f, 1f)
        val color = if (ambient) AmbientInk else colorProvider()
        val outer = size.minDimension / 2f - edgeInset.toPx()
        val length = tickLength.toPx()
        val thin = if (ambient) 1.dp.toPx() else 2.dp.toPx()
        val bold = if (ambient) 1.dp.toPx() else 3.dp.toPx()
        for (i in 0 until ticks.count) {
            if (!ambient && ticks.isUnderHead(i, shown)) continue
            val lit = ticks.isLit(i, shown)
            val ink = if (lit) color else if (ambient || trackColor == null) continue else trackColor
            val major = i % PerimeterTicks.MAJOR_EVERY == 0
            tick(ticks.unitX[i], ticks.unitY[i], outer, if (major) length * MAJOR_RATIO else length, ink, if (major) bold else thin)
        }
        if (!ambient && shown != 0f) {
            // The head sits at the exact value, in the clear space the tick loop leaves for it.
            val angle = ticks.headRadians(shown)
            val radius = outer - length * MAJOR_RATIO / 2f
            val head = Offset(center.x + cos(angle) * radius, center.y + sin(angle) * radius)
            drawCircle(color, radius = HEAD_RADIUS.toPx(), center = head)
        }
    }
}

private fun DrawScope.tick(unitX: Float, unitY: Float, outer: Float, length: Float, color: Color, width: Float) {
    val inner = outer - length
    drawLine(
        color = color,
        start = Offset(center.x + unitX * inner, center.y + unitY * inner),
        end = Offset(center.x + unitX * outer, center.y + unitY * outer),
        strokeWidth = width,
        cap = StrokeCap.Round,
    )
}

private val AmbientInk = Color.White.copy(alpha = 0.7f)
private val HEAD_RADIUS = 4.5.dp
private const val MAJOR_RATIO = 1.6f

/**
 * Geometry of the sixty-tick ring, independent of its size: sixty equal steps over the rim that [topGapDeg] leaves
 * free. A closed circle has 60 ticks; an open ring also closes its far end with a 61st.
 */
internal class PerimeterTicks(topGapDeg: Float) {
    private val gap = topGapDeg.coerceIn(0f, 180f)
    private val span = 360f - gap
    val count = if (gap > 0f) STEPS + 1 else STEPS
    val unitX = FloatArray(count) { cos(radians(startDeg + span * it / STEPS)) }
    val unitY = FloatArray(count) { sin(radians(startDeg + span * it / STEPS)) }

    private val startDeg get() = -90f + gap / 2f

    /** Ticks the value has reached: clockwise from the start when positive, back from the end when negative. */
    fun isLit(index: Int, fraction: Float): Boolean =
        fraction != 0f && stepsFromStart(index, fraction) <= abs(fraction) * STEPS + EPSILON

    /** True for the one or two ticks the head dot would touch. */
    fun isUnderHead(index: Int, fraction: Float): Boolean =
        fraction != 0f && abs(stepsFromStart(index, fraction) - abs(fraction) * STEPS) < HEAD_CLEARANCE

    private fun stepsFromStart(index: Int, fraction: Float): Int =
        if (fraction > 0f) index else if (gap > 0f) STEPS - index else (STEPS - index) % STEPS

    /** Angle of the head: clockwise from the right of the gap, or counter-clockwise from its left. */
    fun headRadians(fraction: Float): Float =
        radians(if (fraction >= 0f) startDeg + span * fraction else -90f - gap / 2f + span * fraction)

    private fun radians(deg: Float) = (deg * Math.PI / 180.0).toFloat()

    companion object {
        const val STEPS = 60
        const val MAJOR_EVERY = 5
        private const val EPSILON = 1e-3f
        /** In steps: one step is about 9dp of rim on a 227dp round. */
        private const val HEAD_CLEARANCE = 0.85f
    }
}
