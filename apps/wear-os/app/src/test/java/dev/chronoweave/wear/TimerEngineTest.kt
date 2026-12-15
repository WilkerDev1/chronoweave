package dev.chronoweave.wear

import dev.chronoweave.wear.data.PendingWearAction
import dev.chronoweave.wear.data.TimerEngine
import dev.chronoweave.wear.data.TimerIntent
import dev.chronoweave.wear.data.TimerState
import dev.chronoweave.wear.data.WearActionType
import dev.chronoweave.wear.data.WearQuickActivity
import dev.chronoweave.wear.data.WearTimer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TimerEngineTest {

    private val reading = WearQuickActivity("qa-read", "Lectura", "#FFAF91")
    private val coding = WearQuickActivity("qa-code", "Código", "#A5D3B7")
    private val min = 60_000L

    @Test
    fun elapsedFormulaRunningAndPaused() {
        val running = WearTimer("a", "A", "#fff", TimerState.RUNNING, accumulatedMs = 5 * min, runningSinceEpochMs = 1_000_000)
        assertEquals(5 * min + 30_000, running.currentElapsedMs(1_000_000 + 30_000))
        val paused = running.copy(state = TimerState.PAUSED)
        assertEquals(5 * min, paused.currentElapsedMs(9_999_999_999))
        // Clock going backwards never yields negative live time.
        assertEquals(5 * min, running.currentElapsedMs(999_000))
    }

    @Test
    fun pauseResumeExcludesPausedSpanWithZeroDrift() {
        var timers = TimerEngine.apply(emptyList(), null, TimerIntent.Start(reading), 0, "s1").timers
        val id = timers.single().id
        timers = TimerEngine.apply(timers, id, TimerIntent.Pause(id), 10 * min, "p1").timers
        assertEquals(10 * min, timers.single().currentElapsedMs(25 * min)) // frozen while paused
        timers = TimerEngine.apply(timers, id, TimerIntent.Resume(id), 30 * min, "r1").timers
        assertEquals(TimerState.RUNNING, timers.single().state)
        // 10 min before pause + 5 min after resume; the 20 min pause is excluded.
        assertEquals(15 * min, timers.single().currentElapsedMs(35 * min))
        assertEquals(20 * min, timers.single().effectiveStartEpochMs(35 * min))
    }

    @Test
    fun bezelAdjustRebasesRunningAndPausedTimers() {
        var timers = TimerEngine.apply(emptyList(), null, TimerIntent.Start(reading), 0, "s1").timers
        val id = timers.single().id
        val adj = TimerEngine.apply(timers, id, TimerIntent.Adjust(id, 10 * min), 5 * min, "a1")
        timers = adj.timers
        assertEquals(15 * min, timers.single().currentElapsedMs(5 * min))
        assertEquals(16 * min, timers.single().currentElapsedMs(6 * min)) // keeps ticking from the adjusted value
        assertEquals(600L, adj.action!!.adjustDeltaSecs)

        timers = TimerEngine.apply(timers, id, TimerIntent.Pause(id), 6 * min, "p1").timers
        val down = TimerEngine.apply(timers, id, TimerIntent.Adjust(id, -5 * min), 7 * min, "a2")
        assertEquals(11 * min, down.timers.single().currentElapsedMs(100 * min))
        assertEquals(TimerState.PAUSED, down.timers.single().state)
    }

    @Test
    fun adjustClampsAtZeroAndReportsAppliedDelta() {
        val timers = listOf(WearTimer("a", "A", "#fff", TimerState.PAUSED, 3 * min, 0))
        val m = TimerEngine.apply(timers, null, TimerIntent.Adjust("a", -10 * min), 0, "x")
        assertEquals(0L, m.timers.single().accumulatedMs)
        assertEquals(-180L, m.action!!.adjustDeltaSecs)
        // Nothing left to subtract: no-op, no queued action.
        assertNull(TimerEngine.apply(m.timers, null, TimerIntent.Adjust("a", -min), 0, "y").action)
    }

    @Test
    fun multiTimerIsolation_onlyTheTargetChanges() {
        var m = TimerEngine.apply(emptyList(), null, TimerIntent.Start(reading), 0, "s1")
        m = TimerEngine.apply(m.timers, m.selectedTimerId, TimerIntent.Start(coding), 2 * min, "s2")
        assertEquals(2, m.timers.size)
        assertTrue(m.timers.all { it.isRunning }) // starting a favorite never interrupts others
        val (a, b) = m.timers
        val paused = TimerEngine.apply(m.timers, m.selectedTimerId, TimerIntent.Pause(a.id), 5 * min, "p1")
        assertEquals(TimerState.PAUSED, paused.timers[0].state)
        assertEquals(b, paused.timers[1]) // untouched bit-for-bit
        val stopped = TimerEngine.apply(paused.timers, paused.selectedTimerId, TimerIntent.Stop(b.id), 6 * min, "x1")
        assertEquals(listOf(paused.timers[0]), stopped.timers)
        assertEquals(4 * min, stopped.removed!!.accumulatedMs)
        assertEquals(1, stopped.removedIndex)
        // Undo restores identity and position.
        assertEquals(listOf(paused.timers[0].id, b.id), TimerEngine.restore(stopped.timers, stopped.removed!!, 1).map { it.id })
    }

    @Test
    fun startingAnActiveFavoriteFocusesOrResumesInsteadOfDuplicating() {
        var m = TimerEngine.apply(emptyList(), null, TimerIntent.Start(reading), 0, "s1")
        val again = TimerEngine.apply(m.timers, null, TimerIntent.Start(reading), min, "s2")
        assertEquals(1, again.timers.size)
        assertNull(again.action)
        assertEquals(m.timers.single().id, again.selectedTimerId)

        m = TimerEngine.apply(m.timers, null, TimerIntent.Pause(m.timers.single().id), min, "p1")
        val resumed = TimerEngine.apply(m.timers, null, TimerIntent.Start(reading), 2 * min, "s3")
        assertEquals(TimerState.RUNNING, resumed.timers.single().state)
        assertEquals(WearActionType.RESUME, resumed.action!!.type)
    }

    @Test
    fun enqueueCoalescesConsecutiveAdjustsOfSameTimer() {
        val a1 = PendingWearAction("1", WearActionType.ADJUST, timerId = "t", adjustDeltaSecs = 60, clientTsMs = 1)
        val a2 = PendingWearAction("2", WearActionType.ADJUST, timerId = "t", adjustDeltaSecs = 240, clientTsMs = 2)
        val q = TimerEngine.enqueue(TimerEngine.enqueue(emptyList(), a1), a2)
        assertEquals(1, q.size)
        assertEquals(300L, q.single().adjustDeltaSecs)
        val cancel = PendingWearAction("3", WearActionType.ADJUST, timerId = "t", adjustDeltaSecs = -300, clientTsMs = 3)
        assertTrue(TimerEngine.enqueue(q, cancel).isEmpty())
        val other = PendingWearAction("4", WearActionType.PAUSE, timerId = "t", clientTsMs = 4)
        assertEquals(2, TimerEngine.enqueue(q, other).size)
    }
}
