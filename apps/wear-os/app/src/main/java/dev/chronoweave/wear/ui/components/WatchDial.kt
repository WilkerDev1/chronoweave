package dev.chronoweave.wear.ui.components

import android.graphics.Paint
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.gestures.Orientation
import androidx.compose.foundation.gestures.draggable
import androidx.compose.foundation.gestures.rememberDraggableState
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.wear.compose.material3.TimeText
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.floor
import kotlin.math.roundToInt
import kotlin.math.sin

/** Flat instrument inks. Local to the dials: the shared color scheme keeps its own roles. */
object DialInk {
    /** Digits and the «now» hand. */
    val ivory = Color(0xFFF5EAE1)
    /** Names. */
    val name = Color(0xFFD4C3B8)
    /** Decorative engraving only: never text, never a state. */
    val engraving = Color(0xFF574B43)
    val copper = Color(0xFFFFAF91)
    val sage = Color(0xFFA5D3B7)
    val onSage = Color(0xFF0D3727)
    val ochre = Color(0xFFF4C06E)
    val onOchre = Color(0xFF412B00)
}

/**
 * The engraved crown of the instrument, prepared once per diameter. Every proportion comes from the 432 px master
 * (centre 216, 216): the crystal outside 0.975 R stays black, 60 indices hang from there with every fifth one longer,
 * 60 short incisions sit between them, and the solid tip travels at 0.94 R.
 *
 * Pure geometry (no Android types): the painter only walks these buffers.
 */
internal class DialGeometry(val diameter: Float) {
    val radius = diameter / 2f
    val majorWidth = strokePx(3f)
    val minorWidth = strokePx(2f)
    val incisionWidth = strokePx(1f)
    val tipOrbit = radius * TIP_ORBIT
    val tipRadius = radius * TIP_RADIUS_PX / MASTER_RADIUS

    /** `x0, y0, x1, y1` per line, clockwise from 12. */
    val majors = FloatArray(MAJORS * 4)
    val minors = FloatArray((STEPS - MAJORS) * 4)
    val incisions = FloatArray(STEPS * 4)

    init {
        var major = 0
        var minor = 0
        for (i in 0 until STEPS) {
            if (i % MAJOR_EVERY == 0) {
                line(majors, major++, i * 6f, 14f, majorWidth)
            } else {
                line(minors, minor++, i * 6f, 8f, minorWidth)
            }
            line(incisions, i, i * 6f + 3f, 4f, incisionWidth)
        }
    }

    private fun strokePx(master: Float): Float = (radius * master / MASTER_RADIUS).roundToInt().coerceAtLeast(1).toFloat()

    private fun line(into: FloatArray, index: Int, degrees: Float, lengthPx: Float, width: Float) {
        val rad = Math.toRadians(degrees - 90.0)
        val outer = radius * CRYSTAL
        val inner = outer - radius * lengthPx / MASTER_RADIUS
        // On the axes an odd stroke is centred on a pixel, not on the seam between two.
        val snap = if (width.toInt() % 2 == 1) 0.5f else 0f
        val dx = if (degrees % 180f == 0f) snap else 0f
        val dy = if (degrees % 180f == 90f) snap else 0f
        val o = index * 4
        into[o] = radius + (cos(rad) * inner).toFloat() + dx
        into[o + 1] = radius + (sin(rad) * inner).toFloat() + dy
        into[o + 2] = radius + (cos(rad) * outer).toFloat() + dx
        into[o + 3] = radius + (sin(rad) * outer).toFloat() + dy
    }

    companion object {
        const val STEPS = 60
        const val MAJOR_EVERY = 5
        const val MAJORS = STEPS / MAJOR_EVERY
        const val MASTER_RADIUS = 216f
        const val CRYSTAL = 0.975f
        const val TIP_ORBIT = 0.94f
        const val TIP_RADIUS_PX = 4f

        /** Indices reached by [position] (0..60, in steps), counting the one at 12. */
        fun litIndices(position: Float): Int = (floor(position + EPSILON).toInt() + 1).coerceIn(0, STEPS)

        /** The index hidden by the tip, or -1 when the tip travels between two of them. */
        fun hiddenIndex(position: Float): Int {
            val nearest = position.roundToInt()
            return if (abs(nearest - position) < TIP_COVER) nearest % STEPS else -1
        }

        fun litMajors(lit: Int): Int = if (lit <= 0) 0 else (lit - 1) / MAJOR_EVERY + 1

        private const val EPSILON = 1e-3f
        private const val TIP_COVER = 0.42f
    }
}

/** Walks the buffers of [DialGeometry] with two ready paints: drawing a frame allocates nothing. */
internal class DialPainter(private val geometry: DialGeometry) {
    private val stroke = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeCap = Paint.Cap.BUTT
    }
    private val solid = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }

    fun draw(canvas: android.graphics.Canvas, position: Float, litArgb: Int, engravedArgb: Int, tipScale: Float, lit: Boolean) {
        val g = geometry
        stroke.color = engravedArgb
        stroke.strokeWidth = g.incisionWidth
        canvas.drawLines(g.incisions, stroke)

        val reached = if (lit) DialGeometry.litIndices(position) else 0
        val hidden = if (lit) DialGeometry.hiddenIndex(position) else -1
        val hiddenMajor = if (hidden >= 0 && hidden % DialGeometry.MAJOR_EVERY == 0) hidden / DialGeometry.MAJOR_EVERY else -1
        val hiddenMinor = if (hidden >= 0 && hiddenMajor < 0) hidden - hidden / DialGeometry.MAJOR_EVERY - 1 else -1
        val litMajors = DialGeometry.litMajors(reached)
        val litMinors = reached - litMajors

        stroke.strokeWidth = g.majorWidth
        span(canvas, g.majors, litMajors, DialGeometry.MAJORS, hiddenMajor)
        stroke.color = litArgb
        span(canvas, g.majors, 0, litMajors, hiddenMajor)
        stroke.strokeWidth = g.minorWidth
        span(canvas, g.minors, 0, litMinors, hiddenMinor)
        stroke.color = engravedArgb
        span(canvas, g.minors, litMinors, DialGeometry.STEPS - DialGeometry.MAJORS, hiddenMinor)

        if (lit) {
            val angle = (position * 6f - 90f) * RADIANS
            solid.color = litArgb
            canvas.drawCircle(g.radius + cos(angle) * g.tipOrbit, g.radius + sin(angle) * g.tipOrbit, g.tipRadius * tipScale, solid)
        }
    }

    /** Lines [from, to) of [lines] except [skip], in at most two runs. */
    private fun span(canvas: android.graphics.Canvas, lines: FloatArray, from: Int, to: Int, skip: Int) {
        if (skip in from until to) {
            if (skip > from) canvas.drawLines(lines, from * 4, (skip - from) * 4, stroke)
            if (skip + 1 < to) canvas.drawLines(lines, (skip + 1) * 4, (to - skip - 1) * 4, stroke)
        } else if (to > from) {
            canvas.drawLines(lines, from * 4, (to - from) * 4, stroke)
        }
    }

    private companion object {
        const val RADIANS = (Math.PI / 180.0).toFloat()
    }
}

/** Rebuilds the crown only when the measured diameter changes. */
private class DialPainterCache {
    private var painter: DialPainter? = null
    private var diameter = 0f

    fun at(diameterPx: Float): DialPainter {
        painter?.let { if (diameter == diameterPx) return it }
        diameter = diameterPx
        return DialPainter(DialGeometry(diameterPx)).also { painter = it }
    }
}

/**
 * The 60 + 60 OLED crown. [position] (0..60 steps, clockwise from 12), [ink] and [tipScale] are read only while
 * drawing, so a running second, an unwinding Pomodoro or a color change never recompose anything. [lit] = false
 * shows the bare engraving.
 */
@Composable
fun WatchDial(
    position: () -> Float,
    ink: () -> Color,
    modifier: Modifier = Modifier,
    tipScale: () -> Float = { 1f },
    lit: Boolean = true,
) {
    val cache = remember { DialPainterCache() }
    val engraved = remember { DialInk.engraving.toArgb() }
    Canvas(modifier.fillMaxSize()) {
        val painter = cache.at(size.minDimension)
        val at = position()
        val argb = ink().toArgb()
        val tip = tipScale()
        drawIntoCanvas { painter.draw(it.nativeCanvas, at, argb, engraved, tip, lit) }
    }
}

/** Largest type a fixed dial can hold without clipping; lists and reviews keep the full system scale. */
private const val MAX_DIAL_FONT_SCALE = 1.2f

/** Bounds the font scale inside a fixed round composition, where text cannot reflow or scroll. */
@Composable
fun DialType(content: @Composable () -> Unit) {
    val density = LocalDensity.current
    if (density.fontScale <= MAX_DIAL_FONT_SCALE) {
        content()
    } else {
        val bounded = remember(density) { Density(density.density, MAX_DIAL_FONT_SCALE) }
        CompositionLocalProvider(LocalDensity provides bounded, content = content)
    }
}

/** System clock at 12, curved just inside an engraving that ends [inset] from the edge. Hidden in ambient. */
@Composable
fun InstrumentTimeText(inset: Dp) {
    if (!LocalAmbient.current.isAmbient) TimeText(contentPadding = PaddingValues(top = inset))
}

/**
 * Vertical swipe as detents (up = next), for watches without a bezel and one-finger use. Only the vertical axis is
 * claimed once past the touch slop: horizontal drags stay with the pager and the system's swipe to dismiss.
 */
@Composable
fun Modifier.verticalSteps(enabled: Boolean = true, onStep: (Int) -> Unit): Modifier {
    val latest by rememberUpdatedState(onStep)
    val stepPx = with(LocalDensity.current) { SWIPE_STEP.toPx() }
    val travelled = remember { floatArrayOf(0f) }
    val drag = rememberDraggableState { delta ->
        travelled[0] += delta
        while (abs(travelled[0]) >= stepPx) {
            val up = travelled[0] < 0f
            travelled[0] += if (up) stepPx else -stepPx
            latest(if (up) 1 else -1)
        }
    }
    return draggable(
        state = drag,
        orientation = Orientation.Vertical,
        enabled = enabled,
        onDragStarted = { travelled[0] = 0f },
    )
}

private val SWIPE_STEP = 30.dp
