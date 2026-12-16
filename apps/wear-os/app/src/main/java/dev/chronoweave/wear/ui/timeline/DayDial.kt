package dev.chronoweave.wear.ui.timeline

import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import dev.chronoweave.wear.ui.components.DialGeometry
import kotlin.math.cos
import kotlin.math.roundToInt
import kotlin.math.sin

/**
 * Everything the 24 hour crown needs, measured once per diameter and picture (00 on top, 06 right, 12 below, 18
 * left): 24 hour indices and their quarters, two concentric lanes inside 0.81–0.91 R with black between them, the
 * thin line of a third overlap, and the mark diamonds. [draw] only walks these buffers: it allocates nothing.
 */
internal class DayDialPainter(diameter: Float, timeline: DayTimeline, colorOf: (String) -> Int, engraved: Int, private val ivory: Int, sage: Int) {
    private val r = diameter / 2f
    private val unit = r / DialGeometry.MASTER_RADIUS

    private val hours: FloatArray
    private val quarters: FloatArray
    private val poles: FloatArray

    private val count = timeline.bands.size
    private val starts = FloatArray(count) { timeline.angleOf(timeline.bands[it].startMin.toFloat()) - 90f }
    private val sweeps = FloatArray(count) { maxOf(timeline.angleOf(timeline.bands[it].durationMin.toFloat()), MIN_SWEEP) }
    private val lanes = IntArray(count) { timeline.bands[it].lane }
    private val inks = IntArray(count) { colorOf(timeline.bands[it].hex) }
    private val resting = IntArray(count) { (inks[it] and 0x00FFFFFF) or (RESTING_ALPHA shl 24) }
    private val ovals = Array(LANE_ORBITS.size) { lane -> (r * LANE_ORBITS[lane]).let { o -> RectF(r - o, r - o, r + o, r + o) } }

    private val marks = Path()
    private val pending = Path()

    private val tick = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE; color = engraved }
    private val band = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE; strokeCap = Paint.Cap.BUTT }
    private val solid = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
    private val sageFill = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL; color = sage }
    private val sageLine = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE; color = sage; strokeWidth = 2f * unit }
    private val cut = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE; color = -0x1000000; strokeWidth = 4f * unit }

    init {
        val h = ArrayList<Float>()
        val q = ArrayList<Float>()
        val p = ArrayList<Float>()
        var minute = 0
        while (minute < timeline.length) {
            val angle = timeline.angleOf(minute.toFloat())
            when {
                minute % 60 != 0 -> line(q, angle, 4f)
                timeline.hourAt(minute) % 6 == 0 -> line(p, angle, 14f)
                else -> line(h, angle, 8f)
            }
            minute += 15
        }
        hours = h.toFloatArray()
        quarters = q.toFloatArray()
        poles = p.toFloatArray()
        for (e in timeline.events) {
            when (e.kind) {
                DayEventKind.MARK -> diamond(marks, timeline.angleOf(e.minute + 0.5f), MARK_ORBIT)
                DayEventKind.PENDING_MARK -> diamond(pending, timeline.angleOf(e.minute + 0.5f), MARK_ORBIT)
                DayEventKind.START -> Unit
            }
        }
    }

    private fun line(into: MutableList<Float>, degrees: Float, lengthPx: Float) {
        val a = Math.toRadians(degrees - 90.0)
        val outer = r * DialGeometry.CRYSTAL
        val inner = outer - lengthPx * unit
        into += r + (cos(a) * inner).toFloat()
        into += r + (sin(a) * inner).toFloat()
        into += r + (cos(a) * outer).toFloat()
        into += r + (sin(a) * outer).toFloat()
    }

    private fun diamond(into: Path, degrees: Float, orbit: Float) {
        val a = Math.toRadians(degrees - 90.0)
        val ux = cos(a).toFloat()
        val uy = sin(a).toFloat()
        val cx = r + ux * r * orbit
        val cy = r + uy * r * orbit
        val along = 8f * unit
        val across = 5.5f * unit
        into.moveTo(cx + ux * along, cy + uy * along)
        into.lineTo(cx - uy * across, cy + ux * across)
        into.lineTo(cx - ux * along, cy - uy * along)
        into.lineTo(cx + uy * across, cy - ux * across)
        into.close()
    }

    /** [selected] = band under the tip, or -1 to show the whole day at full ink. Angles in degrees from midnight. */
    fun draw(canvas: Canvas, nowDeg: Float, tipDeg: Float, tipArgb: Int, selected: Int) {
        tick.strokeWidth = unit.roundToInt().coerceAtLeast(1).toFloat()
        canvas.drawLines(quarters, tick)
        tick.strokeWidth = (2f * unit).roundToInt().coerceAtLeast(1).toFloat()
        canvas.drawLines(hours, tick)
        tick.strokeWidth = (3f * unit).roundToInt().coerceAtLeast(1).toFloat()
        canvas.drawLines(poles, tick)

        for (i in 0 until count) {
            band.color = if (selected < 0 || selected == i) inks[i] else resting[i]
            band.strokeWidth = r * LANE_WIDTHS[lanes[i]]
            canvas.drawArc(ovals[lanes[i]], starts[i], sweeps[i], false, band)
        }
        canvas.drawPath(marks, cut)
        canvas.drawPath(marks, sageFill)
        canvas.drawPath(pending, cut)
        canvas.drawPath(pending, sageLine)

        val now = (nowDeg - 90f) * RADIANS
        solid.color = ivory
        solid.strokeWidth = 3f * unit
        canvas.drawLine(
            r + cos(now) * r * HAND_FROM, r + sin(now) * r * HAND_FROM,
            r + cos(now) * r * HAND_TO, r + sin(now) * r * HAND_TO, solid,
        )
        val tip = (tipDeg - 90f) * RADIANS
        val orbit = r * DialGeometry.TIP_ORBIT
        canvas.drawCircle(r + cos(tip) * orbit, r + sin(tip) * orbit, TIP_PX * unit, cut)
        solid.color = tipArgb
        canvas.drawCircle(r + cos(tip) * orbit, r + sin(tip) * orbit, TIP_PX * unit, solid)
    }

    companion object {
        /** Centre lines of the outer lane, the inner lane and the third-overlap line, as fractions of R. */
        val LANE_ORBITS = floatArrayOf(0.8875f, 0.8325f, 0.79f)
        val LANE_WIDTHS = floatArrayOf(0.045f, 0.045f, 0.012f)
        private const val MARK_ORBIT = 0.86f
        private const val HAND_FROM = 0.70f
        private const val HAND_TO = 0.775f
        private const val TIP_PX = 5f
        private const val MIN_SWEEP = 1f
        private const val RESTING_ALPHA = 0x66
        private const val RADIANS = (Math.PI / 180.0).toFloat()
    }
}
