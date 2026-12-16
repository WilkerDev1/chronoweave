package dev.chronoweave.wear.ui.dial

import android.graphics.Paint
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.sin

/**
 * The rim of the radial selector for one window of nodes and one diameter: two engraved arcs (22–120° and 240–338°)
 * and one index per node that widens into a double one as the selection reaches it. Everything is measured here;
 * drawing a frame reads scalars and allocates nothing.
 */
internal class SelectorPainter(
    private val diameter: Float,
    private val first: Int,
    nodes: List<SelectorNode>,
    inkOf: (SelectorNode) -> Int,
    private val fallbackMark: String?,
    private val engraved: Int,
    private val active: Int,
) {
    private val radius = diameter / 2f
    private val px = radius / MASTER_RADIUS
    private val count = nodes.size
    private val unitX = FloatArray(count)
    private val unitY = FloatArray(count)
    private val inks = IntArray(count)
    private val marks = arrayOfNulls<String>(count)
    private val held = BooleanArray(count)
    private val engraving = FloatArray(ENGRAVED * 2 * 4)

    private val line = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeCap = Paint.Cap.BUTT
    }
    private val solid = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
    private val text = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        textAlign = Paint.Align.CENTER
        textSize = 100f
    }

    /** Baseline shift that centres a glyph, per pixel of text size. */
    private val baseline = -(text.ascent() + text.descent()) / 2f / 100f

    init {
        for (i in 0 until count) {
            val rad = Math.toRadians(nodeAngleDeg(i, count) - 90.0)
            unitX[i] = cos(rad).toFloat()
            unitY[i] = sin(rad).toFloat()
            inks[i] = inkOf(nodes[i])
            marks[i] = nodes[i].emoji ?: fallbackMark
            held[i] = nodes[i].isCurrent || nodes[i].activeTimerId != null
        }
        var o = 0
        for (side in 0..1) for (i in 0 until ENGRAVED) {
            val from = if (side == 0) 22.0 else 240.0
            val rad = Math.toRadians(from + 98.0 * i / (ENGRAVED - 1) - 90.0)
            val outer = radius * CRYSTAL
            val inner = outer - 4f * px
            engraving[o++] = radius + (cos(rad) * inner).toFloat()
            engraving[o++] = radius + (sin(rad) * inner).toFloat()
            engraving[o++] = radius + (cos(rad) * outer).toFloat()
            engraving[o++] = radius + (sin(rad) * outer).toFloat()
        }
    }

    fun fits(diameterPx: Float): Boolean = diameter == diameterPx

    /** [position] is the animated node index: a node between two of them shares the widening. */
    fun draw(canvas: android.graphics.Canvas, position: Float, accent: Int) {
        line.color = engraved
        line.strokeWidth = maxOf(1f, px)
        canvas.drawLines(engraving, line)
        for (i in 0 until count) {
            val near = (1f - abs(first + i - position)).coerceIn(0f, 1f)
            val outer = radius * CRYSTAL
            val inner = outer - (14f + 10f * near) * px
            val split = 5f * near * px
            // Perpendicular to the spoke: the single index opens into two.
            val sx = -unitY[i] * split
            val sy = unitX[i] * split
            line.color = if (near > 0f) accent else inks[i]
            line.strokeWidth = maxOf(1f, 3f * px)
            for (half in -1..1 step 2) {
                canvas.drawLine(
                    radius + unitX[i] * inner + sx * half, radius + unitY[i] * inner + sy * half,
                    radius + unitX[i] * outer + sx * half, radius + unitY[i] * outer + sy * half, line,
                )
            }
            val cx = radius + unitX[i] * radius * MARK_ORBIT
            val cy = radius + unitY[i] * radius * MARK_ORBIT
            val mark = marks[i]
            if (mark != null) {
                val size = (32f + 12f * near) * px
                text.textSize = size
                text.color = inks[i]
                canvas.drawText(mark, cx, cy + baseline * size, text)
            } else {
                solid.color = inks[i]
                canvas.drawCircle(cx, cy, (9f + 5f * near) * px, solid)
            }
            if (held[i]) {
                // Already running or already on the entry: a small filled seal, never color alone (the centre says it).
                solid.color = active
                canvas.drawCircle(radius + unitX[i] * radius * HELD_ORBIT, radius + unitY[i] * radius * HELD_ORBIT, 4f * px, solid)
            }
        }
    }

    private companion object {
        const val MASTER_RADIUS = 216f
        const val CRYSTAL = 0.975f
        const val MARK_ORBIT = 0.785f
        const val HELD_ORBIT = 0.66f
        /** Incisions per arc: one every 98/24 degrees. */
        const val ENGRAVED = 25
    }
}
