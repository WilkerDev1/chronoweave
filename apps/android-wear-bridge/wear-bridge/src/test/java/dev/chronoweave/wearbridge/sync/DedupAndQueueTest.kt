package dev.chronoweave.wearbridge.sync

import dev.chronoweave.wearbridge.protocol.WearAction
import dev.chronoweave.wearbridge.protocol.WearActionType
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DedupAndQueueTest {

    private class FakeClock(var now: Long = 1_000_000L) : Clock {
        override fun nowMs() = now
    }

    private fun action(n: Int, type: WearActionType = WearActionType.PAUSE) =
        WearAction("client-%05d".format(n), type, entryId = "e-$n", clientTsMs = 1_000L + n)

    @Test
    fun same_client_action_id_is_accepted_once() {
        val d = ActionDeduplicator(InMemoryKeyValueStore())
        assertTrue(d.markAccepted("client-00001"))
        assertTrue(d.isDuplicate("client-00001"))
        assertFalse(d.markAccepted("client-00001"))
        assertFalse(d.isDuplicate("client-00002"))
    }

    @Test
    fun dedup_survives_process_restart() {
        val store = InMemoryKeyValueStore()
        ActionDeduplicator(store).markAccepted("client-00001")
        assertTrue(ActionDeduplicator(store).isDuplicate("client-00001"))
    }

    @Test
    fun dedup_evicts_oldest_beyond_capacity() {
        val d = ActionDeduplicator(InMemoryKeyValueStore(), capacity = 3)
        (1..4).forEach { d.markAccepted("client-0000$it") }
        assertFalse(d.isDuplicate("client-00001"))
        assertTrue(d.isDuplicate("client-00004"))
        assertEquals(listOf("client-00003", "client-00004"), d.recentIds(2))
    }

    @Test
    fun dedup_forgets_after_ttl() {
        val clock = FakeClock()
        val d = ActionDeduplicator(InMemoryKeyValueStore(), ttlMs = 1_000, clock = clock)
        d.markAccepted("client-00001")
        clock.now += 999
        assertTrue(d.isDuplicate("client-00001"))
        clock.now += 2
        assertFalse(d.isDuplicate("client-00001"))
    }

    @Test
    fun corrupted_dedup_store_starts_fresh() {
        val store = InMemoryKeyValueStore().apply { putString(ActionDeduplicator.KEY, "{garbage") }
        val d = ActionDeduplicator(store)
        assertEquals(0, d.size())
        assertTrue(d.markAccepted("client-00001"))
    }

    @Test
    fun queue_is_fifo_dedups_and_persists() {
        val store = InMemoryKeyValueStore()
        val q = PendingActionQueue(store)
        assertTrue(q.enqueue(action(1)))
        assertTrue(q.enqueue(action(2, WearActionType.STOP)))
        assertFalse(q.enqueue(action(1)))
        assertEquals(2, q.size())

        val reloaded = PendingActionQueue(store)
        assertEquals(listOf(action(1), action(2, WearActionType.STOP)), reloaded.snapshot())
        reloaded.remove(action(1).clientActionId)
        assertEquals(action(2, WearActionType.STOP), PendingActionQueue(store).peek())
    }

    @Test
    fun queue_drops_oldest_when_full_and_reports_it() {
        val dropped = mutableListOf<String>()
        val q = PendingActionQueue(InMemoryKeyValueStore(), capacity = 2) { dropped += it.clientActionId }
        (1..3).forEach { q.enqueue(action(it)) }
        assertEquals(listOf(action(1).clientActionId), dropped)
        assertEquals(listOf(action(2), action(3)), q.snapshot())
    }
}
