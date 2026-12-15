package dev.chronoweave.wear.ui.components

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

/**
 * Crisp arc hugging the round screen edge (DESIGN_WEAR: 4dp stroke, 0dp glow). Positive [fraction] sweeps
 * clockwise from 12 o'clock, negative counter-clockwise (used by the bezel time scrubber for "-5m").
 */
@Composable
fun PerimeterArc(
    fraction: Float,
    color: Color,
    modifier: Modifier = Modifier,
    trackColor: Color? = null,
    stroke: Dp = 4.dp,
    edgeInset: Dp = 2.dp,
) {
    Canvas(modifier.fillMaxSize()) {
        val strokePx = stroke.toPx()
        val inset = edgeInset.toPx() + strokePx / 2f
        val topLeft = Offset(inset, inset)
        val arcSize = Size(size.width - inset * 2, size.height - inset * 2)
        trackColor?.let {
            drawArc(it, startAngle = 0f, sweepAngle = 360f, useCenter = false, topLeft = topLeft, size = arcSize, style = Stroke(strokePx))
        }
        val sweep = (fraction.coerceIn(-1f, 1f)) * 360f
        if (sweep != 0f) {
            drawArc(
                color = color,
                startAngle = -90f,
                sweepAngle = sweep,
                useCenter = false,
                topLeft = topLeft,
                size = arcSize,
                style = Stroke(width = strokePx, cap = StrokeCap.Butt),
            )
        }
    }
}
