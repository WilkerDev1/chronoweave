package dev.chronoweave.wearbridge.sync

import dev.chronoweave.wearbridge.protocol.WearAction
import dev.chronoweave.wearbridge.protocol.WearActionType
import dev.chronoweave.wearbridge.protocol.WearSnapshot
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.IOException

/**
 * BT-only (phone + watch over Bluetooth, no internet anywhere) and watch-only (watch alone, later reconnecting)
 * edge cases of the phone bridge: durable FIFO queue, acks, stale snapshots, token recovery and `tmp-*` entries the
 * phone app created offline.
 */
class OfflineEdgeCasesTest {

    private class Server : TrackerApi {
        val posted = mutableListOf<JSONObject>()
        var online = true
        var status: (WearAction) -> Int = { 200 }
        var snapshotFetches = 0

        fun snapshot(timers: String = "[]") =
            """{"server_time_ms":5000,"today_total_ms":${posted.size * 1000},"active_timers":$timers,"quick_activities":[],"goals_summary":[]}"""

        override fun postAction(action: WearAction): ApiResult {
            if (!online) return ApiResult.NetworkError(IOException("no internet"))
            val code = status(action)
            if (code !in 200..299) return ApiResult.HttpError(code, "{}")
            posted += action.toJson()
            return ApiResult.Success(200, """{"snapshot":${snapshot()}}""")
        }

        override fun fetchSnapshot(): ApiResult {
            if (!online) return ApiResult.NetworkError(IOException("no internet"))
            snapshotFetches++
            return ApiResult.Success(200, snapshot())
        }
    }

    private lateinit var server: Server
    private lateinit var store: InMemoryKeyValueStore
    private var creds: PhoneSyncCredentials? = PhoneSyncCredentials("https://t.example", "tok-1")
    private var now = 1_800_000_000_000L
    private val published = mutableListOf<WearSnapshot>()
    private var flushSchedules = 0
    private lateinit var engine: WearSyncEngine

    @Before
    fun setUp() {
        server = Server()
        store = InMemoryKeyValueStore()
        published.clear()
        flushSchedules = 0
        engine = newEngine()
    }

    /** A fresh engine over the same durable store = the phone process was killed and restarted. */
    private fun newEngine(queueCapacity: Int = 200) = WearSyncEngine(
        credentialsProvider = { creds },
        apiFactory = { server },
        queue = PendingActionQueue(store, capacity = queueCapacity),
        dedup = ActionDeduplicator(store, clock = { now }),
        cache = SnapshotCache(store),
        publisher = SnapshotPublisher { bytes, _ -> published += WearSnapshot.decode(bytes) },
        scheduler = RetryScheduler { flushSchedules++ },
        clock = { now },
        phoneAliases = PhoneEntryAliases(store),
    )

    private fun send(a: WearAction) = engine.handleActionMessage(a.encode())

    /** START (project + tag + focus) → ADJUST → BOOKMARK → PAUSE → RESUME → STOP, all on the offline START. */
    private fun offlineSession(): List<WearAction> {
        val start = WearAction("start-0001", WearActionType.START, projectId = "p-1", tagId = "t-1", focusTargetSecs = 1500, clientTsMs = now - 60_000)
        return listOf(
            start,
            WearAction("adjust-0002", WearActionType.ADJUST, entryClientRef = start.clientActionId, adjustDeltaSecs = -300, clientTsMs = now - 50_000),
            WearAction("mark-00003", WearActionType.BOOKMARK, entryClientRef = start.clientActionId, clientTsMs = now - 40_000),
            WearAction("pause-0004", WearActionType.PAUSE, entryClientRef = start.clientActionId, clientTsMs = now - 30_000),
            WearAction("resume-005", WearActionType.RESUME, entryClientRef = start.clientActionId, clientTsMs = now - 20_000),
            WearAction("stop-00006", WearActionType.STOP, entryClientRef = start.clientActionId, clientTsMs = now - 10_000),
        )
    }

    @Test
    fun bt_only_every_action_is_queued_acked_and_answered_with_a_stale_snapshot() {
        engine.handleRequestSync(null) // one server copy cached while still online
        server.online = false
        val actions = offlineSession()
        actions.forEachIndexed { i, a ->
            assertEquals(ActionOutcome.QUEUED, send(a))
            val snap = published.last()
            assertTrue("offline answers are stale", snap.stale)
            assertEquals(i + 1, snap.pendingPhoneActions)
            assertTrue("the watch must see its ack or it retries forever", a.clientActionId in snap.ackedActionIds)
        }
        assertTrue(flushSchedules > 0)
        assertTrue(server.posted.isEmpty())
    }

    @Test
    fun offline_session_is_flushed_in_strict_fifo_with_every_field_intact_even_after_a_restart() {
        server.online = false
        val actions = offlineSession()
        actions.forEach { send(it) }

        // The phone process dies while offline; the queue is on disk.
        engine = newEngine()
        assertEquals(actions.size, engine.pendingCount())

        server.online = true
        val flush = engine.flushPending()
        assertEquals(actions.size, flush.delivered)
        assertEquals(0, flush.remaining)
        assertEquals(actions.map { it.clientActionId }, server.posted.map { it.getString("client_action_id") })
        actions.zip(server.posted).forEach { (sent, got) ->
            assertEquals(sent.toJson().toString(), got.toString())
        }
        val start = server.posted.first()
        assertEquals("p-1", start.getString("project_id"))
        assertEquals("t-1", start.getString("tag_id"))
        assertEquals(1500L, start.getLong("focus_target_secs"))
        assertTrue(server.posted.drop(1).all { it.getString("entry_client_ref") == "start-0001" })
        assertFalse(published.last().stale)
        assertEquals(0, published.last().pendingPhoneActions)
    }

    @Test
    fun expired_token_keeps_the_queue_until_a_refreshed_token_flushes_it_in_order() {
        server.online = false
        val actions = offlineSession()
        actions.take(3).forEach { send(it) }

        // Back online but the stored access token expired meanwhile: nothing is lost, no retry storm.
        server.online = true
        server.status = { 401 }
        val blocked = engine.flushPending()
        assertEquals(BlockReason.AUTH, blocked.blockedBy)
        assertEquals(3, blocked.remaining)
        val schedulesAfterAuth = flushSchedules

        // The phone app refreshed its token (savePhoneSyncCredentials → flushPending).
        creds = PhoneSyncCredentials("https://t.example", "tok-2")
        server.status = { 200 }
        actions.drop(3).forEach { send(it) }
        assertEquals(actions.map { it.clientActionId }, server.posted.map { it.getString("client_action_id") })
        assertEquals(0, engine.pendingCount())
        assertEquals(schedulesAfterAuth, flushSchedules)
    }

    @Test
    fun a_duplicate_outside_the_ack_window_is_still_acked() {
        server.online = false
        val ids = (1..12).map { "burst-%04d".format(it) }
        ids.forEach { send(WearAction(it, WearActionType.PAUSE, entryId = "e-1", clientTsMs = now)) }
        assertFalse("ids[0] fell out of the 8-id window", ids[0] in published.last().ackedActionIds)

        // The watch never saw the ack (coalesced DataItems) and resends the oldest one.
        assertEquals(ActionOutcome.DUPLICATE, send(WearAction(ids[0], WearActionType.PAUSE, entryId = "e-1", clientTsMs = now)))
        assertTrue(ids[0] in published.last().ackedActionIds)
        assertEquals(12, engine.pendingCount())
    }

    @Test
    fun watch_action_on_a_phone_offline_timer_waits_for_its_server_id_then_goes_out_rewritten() {
        // BT-only: the phone app started a timer offline and pushed an optimistic snapshot with its tmp id.
        server.online = false
        val tmp = "tmp-6f1c2b9a-0000-4000-8000-000000000001"
        engine.pushSnapshot(
            """{"server_time_ms":$now,"today_total_ms":0,"stale":true,"pending_phone_actions":1,
               "active_timers":[{"entry_id":"$tmp","name":"Leer","state":"running","elapsed_ms":1000}],
               "phone_pending_refs":["$tmp"],"phone_id_aliases":{}}""",
        )
        val optimistic = published.last()
        assertTrue(optimistic.stale)
        assertEquals(1, optimistic.pendingPhoneActions)
        assertEquals(tmp, optimistic.activeTimers.single().entryId)

        // The watch pauses it and then starts something else, all while offline.
        assertEquals(ActionOutcome.QUEUED, send(WearAction("pause-tmp-1", WearActionType.PAUSE, entryId = tmp, clientTsMs = now)))
        assertEquals(ActionOutcome.QUEUED, send(WearAction("start-after", WearActionType.START, clientTsMs = now)))

        // Internet is back but the phone's own create has not been delivered yet: hold, strict FIFO, no WorkManager.
        server.online = true
        val schedules = flushSchedules
        val held = engine.flushPending()
        assertEquals(BlockReason.PHONE_PENDING, held.blockedBy)
        assertEquals(2, held.remaining)
        assertTrue(server.posted.isEmpty())
        assertEquals(schedules, flushSchedules)

        // The phone app flushed its outbox and pushes the server snapshot with the alias: the queue drains now.
        engine.pushSnapshot("""{"server_time_ms":${now + 1},"today_total_ms":0,"phone_id_aliases":{"$tmp":"real-entry-1"},"phone_pending_refs":[]}""")
        assertEquals(listOf("pause-tmp-1", "start-after"), server.posted.map { it.getString("client_action_id") })
        assertEquals("real-entry-1", server.posted.first().getString("entry_id"))
        assertEquals(0, engine.pendingCount())
        assertFalse(published.last().stale)
        assertEquals(2_000L, published.last().todayTotalMs) // state *after* the flush, not the pre-flush push
    }

    @Test
    fun aliases_survive_a_restart_and_a_rejected_phone_create_unblocks_the_queue() {
        val tmpOk = "tmp-aaaaaaaa-0000-4000-8000-000000000001"
        val tmpRejected = "tmp-bbbbbbbb-0000-4000-8000-000000000002"
        engine.pushSnapshot("""{"server_time_ms":1,"stale":true,"phone_pending_refs":["$tmpOk","$tmpRejected"]}""")
        server.online = false
        send(WearAction("stop-rejected", WearActionType.STOP, entryId = tmpRejected, clientTsMs = now))
        send(WearAction("stop-ok-0001", WearActionType.STOP, entryId = tmpOk, clientTsMs = now))

        // Phone reports: tmpOk delivered, tmpRejected gone (the server refused the create).
        engine.pushSnapshot("""{"server_time_ms":2,"stale":true,"phone_id_aliases":{"$tmpOk":"real-ok"},"phone_pending_refs":[]}""")
        engine = newEngine()
        server.online = true
        val flush = engine.flushPending()
        assertEquals(listOf("stop-rejected"), flush.rejectedIds)
        assertEquals(listOf("real-ok"), server.posted.map { it.getString("entry_id") })
        assertEquals(0, flush.remaining)
    }

    @Test
    fun an_older_phone_build_without_hints_holds_a_tmp_action_only_for_a_bounded_time() {
        val tmp = "tmp-cccccccc-0000-4000-8000-000000000003"
        send(WearAction("pause-old-ph", WearActionType.PAUSE, entryId = tmp, clientTsMs = now))
        assertEquals(1, engine.pendingCount())
        assertTrue(server.posted.isEmpty())

        now += 73L * 60 * 60 * 1000
        send(WearAction("start-later1", WearActionType.START, clientTsMs = now))
        assertEquals(listOf("start-later1"), server.posted.map { it.getString("client_action_id") })
        assertEquals(0, engine.pendingCount())
    }

    @Test
    fun optimistic_phone_snapshot_is_what_an_offline_request_sync_serves() {
        engine.handleRequestSync(null) // older server copy
        server.online = false
        engine.pushSnapshot(
            """{"server_time_ms":$now,"today_total_ms":42,"stale":true,
               "active_timers":[{"entry_id":"tmp-dddddddd-0000-4000-8000-000000000004","name":"Offline","state":"running","elapsed_ms":5}]}""",
        )
        engine.handleRequestSync("""{"reason":"app_open"}""".toByteArray())
        val served = published.last()
        assertTrue(served.stale)
        assertEquals(42L, served.todayTotalMs)
        assertEquals("Offline", served.activeTimers.single().name)
    }

    @Test
    fun request_sync_with_fresh_credentials_answers_with_a_server_snapshot() {
        engine.handleRequestSync("""{"reason":"tile"}""".toByteArray())
        assertEquals(1, server.snapshotFetches)
        assertFalse(published.single().stale)

        // Queue blocked by the network: answer straight from the cache, no extra GET that would only time out.
        server.online = false
        send(WearAction("pause-0099", WearActionType.PAUSE, entryId = "e-1", clientTsMs = now))
        val fetches = server.snapshotFetches
        engine.handleRequestSync(null)
        assertEquals(fetches, server.snapshotFetches)
        assertTrue(published.last().stale)
        assertEquals(1, published.last().pendingPhoneActions)
    }

    @Test
    fun evicting_an_offline_start_on_overflow_also_evicts_its_dependants() {
        engine = newEngine(queueCapacity = 3)
        server.online = false
        send(WearAction("start-0001", WearActionType.START, clientTsMs = now))
        send(WearAction("pause-0002", WearActionType.PAUSE, entryClientRef = "start-0001", clientTsMs = now))
        send(WearAction("start-0003", WearActionType.START, clientTsMs = now))
        send(WearAction("stop-00004", WearActionType.STOP, entryClientRef = "start-0003", clientTsMs = now))
        // start-0001 evicted → pause-0002 (which only knows it by reference) goes too.
        assertEquals(listOf("start-0003", "stop-00004"), engine.queue.snapshot().map { it.clientActionId })
    }

    @Test
    fun phone_aliases_ignore_non_tmp_ids_and_reset_on_clear() {
        val a = PhoneEntryAliases(store)
        assertNull(a.isPending("tmp-x"))
        assertTrue(a.update(mapOf("tmp-x" to "real-x", "real-y" to "z", "tmp-z" to "tmp-w"), setOf("tmp-p", "real-q")))
        assertEquals("real-x", a.resolve("tmp-x"))
        assertNull(a.resolve("real-y"))
        assertNull(a.resolve("tmp-z"))
        assertEquals(true, a.isPending("tmp-p"))
        assertEquals(false, a.isPending("real-q"))
        assertFalse("same report twice is not a change", a.update(mapOf("tmp-x" to "real-x"), setOf("tmp-p")))
        assertEquals("real-x", PhoneEntryAliases(store).resolve("tmp-x"))
        a.clear()
        assertNull(PhoneEntryAliases(store).resolve("tmp-x"))
    }
}
