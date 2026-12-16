package dev.chronoweave.wearbridge.protocol

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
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

    // ------------------------------------------------------------------------------------------
    // W1: strict ≤ 4095 B with `hilo`, emojis, escapes and rejections.
    // ------------------------------------------------------------------------------------------

    /** A day with [count] ten-minute blocks over [count] distinct projects and marks on [marked] blocks. */
    private fun thread(count: Int, marked: List<Int> = emptyList()) = DayThread(
        d = 1_797_393_600_000,
        z = "America/Santo_Domingo",
        n = 1440,
        p = (0 until count).map { HiloColor("%06X".format(it * 4099), "Proyecto número $it") },
        b = (0 until count).map { HiloBlock(it * 8, 7, it) },
        m = marked.map { HiloMark(it * 8 + 3, it) },
    )

    private fun flagship() = typical().copy(
        wearCaps = 3,
        activeTimers = typical().activeTimers.map { it.copy(projectId = uuid(900), tagIds = listOf(uuid(901)), revision = 4) },
        ackedActionIds = listOf("ack-1", "ack-2"),
        rejectedActionIds = listOf("rej-1", "rej-2"),
        projects = (1..3).map { ProjectSummary(uuid(500 + it), "Proyecto $it", "#FFAF91") },
        tags = (1..3).map { TagSummary(uuid(600 + it), "tag $it", "#A5D3B7") },
    )

    /** Pads the first timer's ASCII name so the raw encoding is exactly [target] bytes. */
    private fun exactly(target: Int, base: WearSnapshot = typical()): WearSnapshot {
        val empty = base.copy(activeTimers = base.activeTimers.mapIndexed { i, t -> if (i == 0) t.copy(name = "") else t })
        val pad = target - empty.encodeRaw().size
        require(pad >= 0) { "base already ${empty.encodeRaw().size}B" }
        return empty.copy(activeTimers = empty.activeTimers.mapIndexed { i, t -> if (i == 0) t.copy(name = "x".repeat(pad)) else t })
    }

    @Test
    fun boundary_4095_is_published_untouched_and_4096_is_trimmed() {
        val at4095 = exactly(4095)
        assertEquals(4095, at4095.encodeRaw().size)
        val kept = at4095.encodeBounded()
        assertEquals(4095, kept.size)
        assertFalse(WearSnapshot.decode(kept).truncated)

        val at4096 = exactly(4096)
        assertEquals(4096, at4096.encodeRaw().size)
        val trimmed = at4096.encodeBounded()
        assertTrue("got ${trimmed.size}B", trimmed.size <= 4095)
        val back = WearSnapshot.decode(trimmed)
        assertTrue(back.truncated)
        assertEquals(at4096.activeTimers.map { it.entryId }, back.activeTimers.map { it.entryId })
    }

    @Test
    fun emojis_and_escapes_are_measured_in_real_utf8_bytes() {
        // 4-byte emoji, quotes, backslashes, slashes (org.json writes "\/") and control characters (\u0001).
        val nasty = "🙂\"\\/\u0001é中".repeat(12)
        val s = flagship().copy(
            quickActivities = (1..40).map { QuickActivitySummary(uuid(200 + it), "$nasty $it", "#A5D3B7", "🎯") },
            goalsSummary = (1..10).map { GoalSummary(uuid(300 + it), nasty, 1L, 2L, "ahead", "day", GoalScopeRef("all"), 9L) },
            hilo = thread(30).copy(p = thread(30).p.map { it.copy(name = nasty.take(20)) }),
        )
        assertTrue(s.encodeRaw().size >= limit)
        val bytes = s.encodeBounded()
        assertTrue("bounded ${bytes.size}B", bytes.size <= 4095)
        // The bytes are what JSON says they are: decodable, and identical when re-measured.
        val back = WearSnapshot.decode(bytes)
        assertEquals(bytes.size, String(bytes, Charsets.UTF_8).toByteArray(Charsets.UTF_8).size)
        assertEquals(s.activeTimers.map { it.entryId }, back.activeTimers.map { it.entryId })
        assertEquals(listOf("rej-1", "rej-2"), back.rejectedActionIds)
        assertEquals(3, back.wearCaps)
    }

    @Test
    fun hilo_is_trimmed_first_keeping_marked_and_recent_blocks_with_dense_indices() {
        val base = flagship()
        val h = thread(160, marked = listOf(0, 3))
        val s = base.copy(hilo = h)
        assertTrue("precondition", s.encodeRaw().size >= limit)
        assertTrue("operational part alone fits", base.encodeRaw().size < limit - 200)

        val bytes = s.encodeBounded()
        assertTrue(bytes.size <= 4095)
        val back = WearSnapshot.decode(bytes)
        // Nothing operational was touched.
        assertFalse(back.truncated)
        assertEquals(base.copy(hilo = null), back.copy(hilo = null))
        assertNotNull(back.hilo)
        val t = back.hilo!!
        assertTrue(t.cut)
        assertTrue(t.b.size in 3 until 160)
        // Marked blocks survive (both marks still point at their own block) and so does the newest one.
        assertEquals(2, t.m.size)
        assertEquals(listOf(h.b[0].startMin, h.b[3].startMin), t.m.map { t.b[it.blockIdx].startMin })
        assertEquals(t.m.map { it.min }, h.m.map { it.min })
        assertTrue(t.b.any { it.startMin == h.b.last().startMin })
        // Original order, rebuilt dictionary, every index valid.
        assertEquals(t.b.map { it.startMin }.sorted(), t.b.map { it.startMin })
        assertEquals(t.b.size, t.p.size)
        assertTrue(t.b.all { it.colorIdx in t.p.indices })
        // One more block would not have fitted.
        val more = s.copy(hilo = h.keepTop(t.b.size + 1)).encodeRaw().size
        assertTrue(more >= limit)
    }

    @Test
    fun hilo_is_omitted_before_any_operational_field_when_even_an_empty_day_does_not_fit() {
        val tight = exactly(4060, flagship())
        val s = tight.copy(hilo = thread(5))
        assertTrue(s.encodeRaw().size >= limit)
        assertTrue(tight.copy(hilo = thread(0).copy(cut = true)).encodeRaw().size >= limit)
        val back = WearSnapshot.decode(s.encodeBounded())
        assertNull(back.hilo)
        assertFalse(back.truncated)
        assertEquals(tight, back)
    }

    @Test
    fun catalogs_go_before_acks_rejections_and_classification() {
        val longName = "Nombre larguísimo de catálogo 🙂 ".repeat(3)
        val s = flagship().copy(
            hilo = thread(20),
            projects = (1..12).map { ProjectSummary(uuid(500 + it), longName, "#FFAF91", "🎓") },
            tags = (1..12).map { TagSummary(uuid(600 + it), longName, "#A5D3B7", "🎯") },
            quickActivities = (1..20).map { QuickActivitySummary(uuid(200 + it), longName, "#A5D3B7", "play") },
        )
        val bytes = s.encodeBounded()
        assertTrue(bytes.size <= 4095)
        val back = WearSnapshot.decode(bytes)
        assertNull("hilo goes first", back.hilo)
        assertTrue(back.truncated)
        assertEquals(listOf("rej-1", "rej-2"), back.rejectedActionIds)
        assertEquals(listOf("ack-1", "ack-2"), back.ackedActionIds)
        assertEquals(s.activeTimers.map { Triple(it.projectId, it.tagIds, it.revision) }, back.activeTimers.map { Triple(it.projectId, it.tagIds, it.revision) })
        assertTrue(back.tags.size < s.tags.size)
        assertEquals(3, back.wearCaps)
        val json = JSONObject(String(bytes, Charsets.UTF_8))
        assertTrue(json.has("rejected_action_ids"))
    }
}
