package dev.chronoweave.wear.ui.components

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import dev.chronoweave.wear.ui.theme.ChronoMotion

/**
 * Crisp arc hugging the round screen edge (DESIGN_WEAR: 4dp stroke, 0dp glow). Positive [fraction] sweeps
 * clockwise from 12 o'clock, negative counter-clockwise (used by the bezel time scrubber for "-5m").
 *
 * The sweep settles with a critically damped spring when the target changes (bezel step, goal switch, new
 * Pomodoro phase) — never an infinite animation, and a snap under reduced motion. In ambient mode it draws only a
 * thin static outline of the current value (no track, no motion) to respect burn-in and battery.
 */
@Composable
fun PerimeterArc(
    fraction: Float,
    color: Color,
    modifier: Modifier = Modifier,
    trackColor: Color? = null,
    stroke: Dp = 4.dp,
    edgeInset: Dp = 2.dp,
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
        stroke = stroke,
        edgeInset = edgeInset,
        topGapDeg = topGapDeg,
    )
}

/**
 * Draw-phase overload of [PerimeterArc]: [fractionProvider] and [colorProvider] are read strictly inside
 * [Canvas] during the Draw phase so ticking clocks, Pomodoro countdowns and color transitions never trigger
 * Compose recomposition.
 */
@Composable
fun PerimeterArc(
    fractionProvider: () -> Float,
    colorProvider: () -> Color,
    modifier: Modifier = Modifier,
    trackColor: Color? = null,
    stroke: Dp = 4.dp,
    edgeInset: Dp = 2.dp,
    topGapDeg: Float = 0f,
) {
    val ambient = LocalAmbient.current.isAmbient
    val gap = topGapDeg.coerceIn(0f, 180f)
    val span = 360f - gap
    Canvas(modifier.fillMaxSize()) {
        val strokePx = if (ambient) 1.dp.toPx() else stroke.toPx()
        val inset = edgeInset.toPx() + strokePx / 2f
        val topLeft = Offset(inset, inset)
        val arcSize = Size(size.width - inset * 2, size.height - inset * 2)
        if (!ambient) {
            trackColor?.let {
                drawArc(it, startAngle = -90f + gap / 2f, sweepAngle = span, useCenter = false, topLeft = topLeft, size = arcSize, style = Stroke(strokePx))
            }
        }
        val shown = fractionProvider().coerceIn(-1f, 1f)
        val sweep = shown * span
        if (sweep != 0f) {
            drawArc(
                color = if (ambient) Color.White.copy(alpha = 0.7f) else colorProvider(),
                // Positive sweeps start just right of the clock gap, negative ones just left of it.
                startAngle = if (sweep > 0f) -90f + gap / 2f else -90f - gap / 2f,
                sweepAngle = sweep,
                useCenter = false,
                topLeft = topLeft,
                size = arcSize,
                style = Stroke(width = strokePx, cap = StrokeCap.Butt),
            )
        }
    }
}
