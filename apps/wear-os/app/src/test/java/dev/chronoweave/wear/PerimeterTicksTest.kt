package dev.chronoweave.wear

import dev.chronoweave.wear.ui.components.PerimeterTicks
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import kotlin.math.hypot

/** The sixty-tick perimeter ring: geometry, lighting and a draw phase that allocates nothing. */
class PerimeterTicksTest {

    private fun lit(ticks: PerimeterTicks, fraction: Float) = (0 until ticks.count).filter { ticks.isLit(it, fraction) }

    @Test
    fun closed_ring_has_sixty_unit_vectors_starting_at_twelve() {
        val t = PerimeterTicks(0f)
        assertEquals(60, t.count)
        for (i in 0 until t.count) assertEquals(1f, hypot(t.unitX[i], t.unitY[i]), 1e-4f)
        assertEquals(0f, t.unitX[0], 1e-4f)
        assertEquals(-1f, t.unitY[0], 1e-4f)
        assertEquals(1f, t.unitX[15], 1e-4f) // three o'clock
    }

    @Test
    fun open_ring_is_symmetric_around_the_clock_gap() {
        val t = PerimeterTicks(48f)
        assertEquals(61, t.count)
        for (i in 0 until t.count) {
            assertEquals(t.unitX[i], -t.unitX[60 - i], 1e-4f)
            assertEquals(t.unitY[i], t.unitY[60 - i], 1e-4f)
        }
    }

    @Test
    fun ticks_light_clockwise_when_positive_and_back_from_the_end_when_negative() {
        val closed = PerimeterTicks(0f)
        assertEquals(emptyList<Int>(), lit(closed, 0f))
        assertEquals((0..10).toList(), lit(closed, 10f / 60f))
        assertEquals(listOf(0) + (55..59), lit(closed, -5f / 60f))
        assertEquals(60, lit(closed, 1f).size)

        val open = PerimeterTicks(48f)
        assertEquals((0..30).toList(), lit(open, 0.5f))
        assertEquals((55..60).toList(), lit(open, -5f / 60f))
        assertEquals(61, lit(open, 1f).size)
        assertEquals(61, lit(open, -1f).size)
    }

    @Test
    fun head_sits_at_the_exact_value() {
        val t = PerimeterTicks(48f)
        assertEquals(Math.toRadians(-66.0).toFloat(), t.headRadians(0f), 1e-4f)
        assertEquals(Math.toRadians(90.0).toFloat(), t.headRadians(0.5f), 1e-4f)
        assertEquals(Math.toRadians(-270.0).toFloat(), t.headRadians(-0.5f), 1e-4f)
    }

    @Test
    fun ticks_make_room_for_the_head() {
        val t = PerimeterTicks(48f)
        assertEquals(listOf(30), (0 until t.count).filter { t.isUnderHead(it, 0.5f) })
        assertEquals(listOf(30, 31), (0 until t.count).filter { t.isUnderHead(it, 30.5f / 60f) })
        assertEquals(listOf(55), (0 until t.count).filter { t.isUnderHead(it, -5f / 60f) })
        assertTrue((0 until t.count).none { t.isUnderHead(it, 0f) })
    }

    @Test
    fun ring_is_drawn_without_allocating_and_the_detail_screen_keeps_its_targets() {
        val ring = File("src/main/java/dev/chronoweave/wear/ui/components/PerimeterArc.kt").readText()
        val draw = ring.substringAfter("Canvas(modifier.fillMaxSize()) {").substringBefore("private val AmbientInk")
        for (bad in listOf("Stroke(", "Path(", "listOf", "FloatArray(", ".map", ".forEach", ".copy(")) {
            assertFalse("$bad allocates while drawing", draw.contains(bad))
        }
        assertTrue("unit vectors are precomputed", ring.contains("remember(topGapDeg) { PerimeterTicks(topGapDeg) }"))

        val detail = File("src/main/java/dev/chronoweave/wear/ui/detail/TimerDetailScreen.kt").readText()
        assertTrue("clock is an isolated leaf", detail.contains("private fun DetailClock("))
        assertTrue("the bookmark shows its whole label", detail.contains("stringResource(R.string.action_bookmark), style = BookmarkStyle"))
        assertTrue("step buttons are 48dp", detail.substringAfter("private fun StepButton(").contains("Modifier.size(48.dp)"))
    }
}
