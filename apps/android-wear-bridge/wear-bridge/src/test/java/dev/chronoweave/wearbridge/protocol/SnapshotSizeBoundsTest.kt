package dev.chronoweave.wearbridge.protocol

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SnapshotSizeBoundsTest {

    private val limit = WearSyncProtocol.MAX_SNAPSHOT_BYTES

    private fun uuid(i: Int) = "00000000-0000-4000-8000-%012d".format(i)

    private fun typical() = WearSnapshot(
        serverTimeMs = 1_765_800_000_000,
        todayTotalMs = 12_345_678,
        dailyGoalTargetMs = 28_800_000,
        activeTimers = (1..2).map { ActiveTimer(uuid(it), "Timer $it", TimerRunState.RUNNING, 60_000L * it, "#FFAF91", uuid(100 + it)) },
        quickActivities = (1..6).map { QuickActivitySummary(uuid(200 + it), "Favorite $it", "#A5D3B7", "play") },
        goalsSummary = (1..2).map { GoalSummary(uuid(300 + it), "Goal $it", 1_000L, 2_000L, "on_track") },
    )

    @Test
    fun typical_snapshot_is_untouched_and_well_under_limit() {
        val s = typical()
        val bytes = s.encodeBounded()
        assertTrue("typical snapshot is ${bytes.size}B", bytes.size < limit / 2)
        val back = WearSnapshot.decode(bytes)
        assertEquals(s, back)
        assertFalse(back.truncated)
    }

    @Test
    fun oversized_snapshot_is_trimmed_below_4kib_keeping_active_timers_first() {
        val longName = "Extremely long activity name that goes on and on " + "éñ中".repeat(20)
        val s = typical().copy(
            activeTimers = (1..5).map { ActiveTimer(uuid(it), longName, if (it % 2 == 0) TimerRunState.PAUSED else TimerRunState.RUNNING, it * 1000L, "#FFAF91", uuid(50 + it)) },
            quickActivities = (1..60).map { QuickActivitySummary(uuid(200 + it), "$longName $it", "#A5D3B7", "icon-name-$it") },
            goalsSummary = (1..20).map { GoalSummary(uuid(400 + it), longName, 5L, 10L, "ahead") },
            ackedActionIds = (1..30).map { "client-action-%04d".format(it) },
        )
        assertTrue("precondition: raw is oversized", s.encodeRaw().size >= limit)

        val bytes = s.encodeBounded()
        assertTrue("bounded snapshot is ${bytes.size}B", bytes.size < limit)

        val back = WearSnapshot.decode(bytes)
        assertTrue(back.truncated)
        // Active timers are the most important payload: all kept, same order, same state/elapsed.
        assertEquals(s.activeTimers.map { it.entryId }, back.activeTimers.map { it.entryId })
        assertEquals(s.activeTimers.map { it.state }, back.activeTimers.map { it.state })
        assertEquals(s.activeTimers.map { it.elapsedMs }, back.activeTimers.map { it.elapsedMs })
        // Lists are trimmed from the tail, never reordered.
        assertEquals(s.quickActivities.take(back.quickActivities.size).map { it.id }, back.quickActivities.map { it.id })
        assertTrue(back.activeTimers.all { it.name.length <= 32 })
        assertEquals(s.todayTotalMs, back.todayTotalMs)
        assertEquals(s.serverTimeMs, back.serverTimeMs)
    }

    @Test
    fun pathological_number_of_timers_still_fits() {
        val s = typical().copy(
            activeTimers = (1..200).map { ActiveTimer(uuid(it), "Timer number $it", TimerRunState.RUNNING, it.toLong(), "#FFAF91", uuid(1000 + it)) },
        )
        val bytes = s.encodeBounded()
        assertTrue(bytes.size < limit)
        val back = WearSnapshot.decode(bytes)
        assertTrue(back.activeTimers.isNotEmpty())
        assertEquals(uuid(1), back.activeTimers.first().entryId)
    }

    @Test
    fun custom_limit_is_strict() {
        val s = typical()
        val exact = s.encodeRaw().size
        // A limit equal to the raw size must still trim (bound is exclusive).
        val bytes = s.encodeBounded(exact)
        assertTrue(bytes.size < exact)
    }
}
