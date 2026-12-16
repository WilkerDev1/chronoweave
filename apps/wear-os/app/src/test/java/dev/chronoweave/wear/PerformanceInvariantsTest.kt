package dev.chronoweave.wear

import dev.chronoweave.wear.data.EmojiIcon
import dev.chronoweave.wear.data.GoalPeriod
import dev.chronoweave.wear.data.TimeMath
import dev.chronoweave.wear.data.TimerState
import dev.chronoweave.wear.data.WearGoalSummary
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.data.WearTimer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * Wear OS frame-rate & Compose stability invariants:
 * - Domain models are @Immutable so Compose skips unchanged rows/screens.
 * - Root containers never read per-second `now` directly (isolated via LocalNowState to leaf Texts & Draw phase).
 * - HorizontalPager sets beyondViewportPageCount = 0 and key = { it }.
 * - TransformingLazyColumn screens cache SurfaceTransformation(spec).
 * - Zero-allocation TimeMath & WearState helpers match exact output semantics.
 */
class PerformanceInvariantsTest {

    @Test
    fun domain_models_are_annotated_immutable_for_compose_skipping() {
        // @Immutable has BINARY retention (consumed by the Compose compiler, not java.lang.reflect at runtime).
        val modelsSrc = File("src/main/java/dev/chronoweave/wear/data/Models.kt").readText()
        for (name in listOf(
            "WearTimer", "WearQuickActivity", "WearProject", "WearTag",
            "WearGoalSummary", "PendingWearAction", "WearPomodoro", "WearState",
        )) {
            val pattern = Regex("@Immutable\\s+(?:@Serializable\\s+)?data class $name\\b")
            assertTrue("$name must be annotated @Immutable", pattern.containsMatchIn(modelsSrc))
        }
        val graceSrc = File("src/main/java/dev/chronoweave/wear/data/StartGrace.kt").readText()
        assertTrue("StartGrace must be @Immutable", Regex("@Immutable\\s+data class StartGrace\\b").containsMatchIn(graceSrc))
        val flagshipSrc = File("src/main/java/dev/chronoweave/wear/data/Flagship.kt").readText()
        assertTrue("PomodoroPreset must be @Immutable", Regex("@Immutable\\s+data class PomodoroPreset\\b").containsMatchIn(flagshipSrc))
    }

    @Test
    fun root_clock_is_isolated_via_local_now_state_and_pager_limits_offscreen_pages() {
        val mainSrc = File("src/main/java/dev/chronoweave/wear/ui/MainActivity.kt").readText()
        assertTrue("uses rememberNowState", mainSrc.contains("rememberNowState("))
        assertTrue("provides LocalNowState", mainSrc.contains("LocalNowState provides nowState"))
        assertFalse("ChronoApp must not pass now = nowState.value to screens", mainSrc.contains("now = nowState.value"))
        assertTrue("HorizontalPager avoids measuring offscreen page", mainSrc.contains("beyondViewportPageCount = 0"))
        assertTrue("HorizontalPager provides stable page key", mainSrc.contains("key = { it }"))

        val deckSrc = File("src/main/java/dev/chronoweave/wear/ui/deck/DeckScreen.kt").readText()
        assertFalse("DeckScreen does not take raw now: Long", deckSrc.contains("now: Long"))
        assertTrue("DeckScreen caches SurfaceTransformation per item", deckSrc.contains("rememberSurfaceTransformation(spec)"))
        assertTrue("DeckScreen isolates ticking to LiveTimerClock leaf", deckSrc.contains("private fun LiveTimerClock("))
        assertTrue("DeckScreen isolates goal label with derivedStateOf", deckSrc.contains("private fun LiveGoalLabel("))
        assertFalse("DeckScreen avoids SubcomposeLayout BoxWithConstraints", deckSrc.contains("BoxWithConstraints"))

        val pomoSrc = File("src/main/java/dev/chronoweave/wear/ui/pomodoro/PomodoroScreen.kt").readText()
        assertFalse("PomodoroScreen does not take raw now: Long", pomoSrc.contains("now: Long"))
        assertTrue("PomodoroScreen drives PerimeterArc in Draw phase", pomoSrc.contains("fractionProvider ="))
        assertTrue("PomodoroScreen isolates countdown leaf", pomoSrc.contains("private fun PomodoroCountdownText("))

        val storeSrc = File("src/main/java/dev/chronoweave/wear/data/ChronoStore.kt").readText()
        assertTrue("ChronoStore decodes off Main thread", storeSrc.contains("flowOn(Dispatchers.Default)"))
        assertTrue("ChronoStore writes off Main thread", storeSrc.contains("withContext(Dispatchers.IO)"))
    }

    @Test
    fun fast_time_math_and_state_aggregations_match_edge_cases() {
        assertEquals("0:00", TimeMath.clock(0L))
        assertEquals("0:00", TimeMath.clock(-5_000L))
        assertEquals("0:59", TimeMath.clock(59_999L))
        assertEquals("10:05", TimeMath.clock(605_000L))
        assertEquals("1:00:00", TimeMath.clock(3_600_000L))
        assertEquals("12:34:56", TimeMath.clock((12 * 3600L + 34 * 60L + 56L) * 1000L))

        assertEquals("00:00", TimeMath.countdown(0L))
        assertEquals("00:00", TimeMath.countdown(-10L))
        assertEquals("00:01", TimeMath.countdown(1L))
        assertEquals("00:01", TimeMath.countdown(1_000L))
        assertEquals("05:00", TimeMath.countdown(300_000L))
        assertEquals("1:00:01", TimeMath.countdown(3_600_001L))

        assertEquals("0:00", TimeMath.hm(0L))
        assertEquals("0:59", TimeMath.hm(59 * 60_000L + 59_999L))
        assertEquals("24:05", TimeMath.hm((24 * 60L + 5L) * 60_000L))

        val now = 1_800_000_000_000L
        val t1 = WearTimer("t1", "A", "#FFAF91", TimerState.PAUSED, 10_000L, now, startedAtEpochMs = now - 30_000L, quickActivityId = "q1")
        val t2 = WearTimer("t2", "B", "#FFAF91", TimerState.RUNNING, 5_000L, now - 20_000L, startedAtEpochMs = now - 20_000L, quickActivityId = "q2")
        val t3 = WearTimer("t3", "C", "#FFAF91", TimerState.RUNNING, 0L, now - 40_000L, startedAtEpochMs = now - 40_000L, quickActivityId = "q1")
        val state = WearState(
            serverUrl = "https://x",
            activeTimers = listOf(t1, t2, t3),
            todayTotalMs = 100_000L,
            todayTotalAtEpochMs = now - 30_000L,
        )
        // Oldest running timer is t3 when nothing is selected.
        assertEquals("t3", state.focusedTimer?.id)
        // Explicit selection wins.
        assertEquals("t1", state.copy(selectedTimerId = "t1").focusedTimer?.id)
        // Live total: t2 ran 20s since max(now-20s, now-30s); t3 ran 30s since max(now-40s, now-30s).
        assertEquals(100_000L + 20_000L + 30_000L, state.todayTotalNow(now))

        val goal = WearGoalSummary("g1", "G", GoalPeriod.DAY, elapsedMs = 50_000L, targetMs = 300_000L, activityIds = listOf("q1"), snapshotAtEpochMs = now - 15_000L)
        assertEquals(50_000L + 15_000L, TimeMath.goalElapsedNow(goal, state.activeTimers, now))

        // Cached EmojiIcon matches repeatedly for valid and invalid inputs.
        repeat(3) {
            assertEquals("📚", EmojiIcon.displayable("📚"))
            assertNull(EmojiIcon.displayable("target"))
            assertNull(EmojiIcon.displayable(null))
        }
    }
}
