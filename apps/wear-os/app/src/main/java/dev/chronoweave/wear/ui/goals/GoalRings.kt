package dev.chronoweave.wear.ui.goals

import android.graphics.Paint
import android.graphics.RectF
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalDensity
import dev.chronoweave.wear.ui.components.DialInk
import dev.chronoweave.wear.ui.theme.ChronoMotion

/** Two concentric arcs measured once per size: 4 dp for the chosen goal, 2 dp inside it for the combined one. */
private class GoalRingPainter(val diameter: Float, density: Float) {
    private val outer = RectF()
    private val inner = RectF()
    private val outerWidth = 4f * density
    private val innerWidth = 2f * density
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeCap = Paint.Cap.BUTT
    }

    init {
        val a = diameter * 0.0125f + outerWidth / 2f // the crystal outside 0.975 R stays black
        outer.set(a, a, diameter - a, diameter - a)
        val b = a + outerWidth / 2f + 4f * density + innerWidth / 2f
        inner.set(b, b, diameter - b, diameter - b)
    }

    fun draw(canvas: android.graphics.Canvas, main: Float, mainArgb: Int, second: Float, secondArgb: Int, track: Int) {
        ring(canvas, outer, outerWidth, main, mainArgb, track)
        if (second >= 0f) ring(canvas, inner, innerWidth, second, secondArgb, track)
    }

    private fun ring(canvas: android.graphics.Canvas, box: RectF, width: Float, fraction: Float, argb: Int, track: Int) {
        paint.strokeWidth = width
        val lit = SPAN * fraction.coerceIn(0f, 1f)
        paint.color = track
        if (lit < SPAN) canvas.drawArc(box, START + lit, SPAN - lit, false, paint)
        paint.color = argb
        if (lit > 0f) canvas.drawArc(box, START, lit, false, paint)
    }

    private companion object {
        const val START = -90f + CLOCK_GAP_DEG / 2f
        const val SPAN = 360f - CLOCK_GAP_DEG
    }
}

/**
 * Each ring measures its own goal in its own period: they are never added up nor compared. [second] null hides the
 * inner one. Both stop at 100 %; the excess is said in text.
 */
@Composable
internal fun GoalRings(main: Float, mainInk: Color, second: Float?, secondInk: Color) {
    val density = LocalDensity.current.density
    val outer = animateFloatAsState(main, ChronoMotion.arc(), label = "goal")
    val inner = animateFloatAsState(second ?: 0f, ChronoMotion.arc(), label = "linkedGoal")
    val outerInk = animateColorAsState(mainInk, ChronoMotion.ink(), label = "goalInk")
    val innerInk = animateColorAsState(secondInk, ChronoMotion.ink(), label = "linkedGoalInk")
    val cache = remember(density) { arrayOfNulls<GoalRingPainter>(1) }
    val track = remember { DialInk.engraving.toArgb() }
    val linked = second != null
    Canvas(Modifier.fillMaxSize()) {
        val painter = cache[0]?.takeIf { it.diameter == size.minDimension } ?: GoalRingPainter(size.minDimension, density).also { cache[0] = it }
        val a = outer.value
        val b = if (linked) inner.value else -1f
        val inkA = outerInk.value.toArgb()
        val inkB = innerInk.value.toArgb()
        drawIntoCanvas { painter.draw(it.nativeCanvas, a, inkA, b, inkB, track) }
    }
}
