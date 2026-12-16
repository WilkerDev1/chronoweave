package dev.chronoweave.wearbridge.sync

import dev.chronoweave.wearbridge.protocol.WearAction
import dev.chronoweave.wearbridge.protocol.WearActionType
import dev.chronoweave.wearbridge.protocol.WearSnapshot
import dev.chronoweave.wearbridge.protocol.WearSyncProtocol
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.IOException

class WearSyncEngineTest {

    /** Scriptable server. */
    private class FakeApi : TrackerApi {
        val posted = mutableListOf<String>()
        val bodies = mutableListOf<String>()
        var online = true
        var actionStatus: (WearAction) -> Int = { 200 }
        var snapshotFetches = 0

        private fun snapshotJson(note: Int) =
            """{"server_time_ms":${2_000 + note},"today_total_ms":${posted.size * 1000},"active_timers":[],"quick_activities":[],"goals_summary":[]}"""

        override fun postAction(action: WearAction): ApiResult {
            if (!online) return ApiResult.NetworkError(IOException("offline"))
            val code = actionStatus(action)
            if (code !in 200..299) return ApiResult.HttpError(code, "{}")
            posted += action.clientActionId
            bodies += action.toJson().toString()
            return ApiResult.Success(200, """{"snapshot":${snapshotJson(posted.size)},"duplicate":false}""")
        }

        override fun fetchSnapshot(): ApiResult {
            if (!online) return ApiResult.NetworkError(IOException("offline"))
            snapshotFetches++
            return ApiResult.Success(200, snapshotJson(0))
        }
    }

    private lateinit var api: FakeApi
    private lateinit var store: InMemoryKeyValueStore
    private var creds: PhoneSyncCredentials? = PhoneSyncCredentials("https://t.example", "tok")
    private val published = mutableListOf<Pair<WearSnapshot, Boolean>>()
    private var publishedSizes = mutableListOf<Int>()
    private var flushSchedules = 0
    private lateinit var engine: WearSyncEngine

    @Before
    fun setUp() {
        api = FakeApi()
        store = InMemoryKeyValueStore()
        published.clear(); publishedSizes.clear(); flushSchedules = 0
        engine = newEngine()
    }

    private fun newEngine() = WearSyncEngine(
        credentialsProvider = { creds },
        apiFactory = { api },
        queue = PendingActionQueue(store),
        dedup = ActionDeduplicator(store),
        cache = SnapshotCache(store),
        publisher = SnapshotPublisher { bytes, urgent ->
            publishedSizes += bytes.size
            published += WearSnapshot.decode(bytes) to urgent
        },
        scheduler = RetryScheduler { flushSchedules++ },
        clock = Clock { 1_000L },
    )

    private fun action(id: String, type: WearActionType = WearActionType.PAUSE) =
        WearAction(id, type, entryId = "entry-1", clientTsMs = 1_000).encode()

    @Test
    fun action_is_forwarded_and_fresh_snapshot_pushed_with_ack() {
        assertEquals(ActionOutcome.FORWARDED, engine.handleActionMessage(action("watch-act-001")))
        assertEquals(listOf("watch-act-001"), api.posted)
        val (snap, urgent) = published.single()
        assertTrue(urgent)
        assertFalse(snap.stale)
        assertEquals(listOf("watch-act-001"), snap.ackedActionIds)
        assertEquals(0, snap.pendingPhoneActions)
        assertEquals(1_000L, snap.todayTotalMs) // came from the POST response, no extra GET
        assertEquals(0, api.snapshotFetches)
    }

    @Test
    fun quick_start_without_ids_and_with_project_or_tag_is_forwarded() {
        val bare = WearAction("watch-qs-0001", WearActionType.START, clientTsMs = 1_000).encode()
        val project = WearAction("watch-qs-0002", WearActionType.START, projectId = "p-1", clientTsMs = 1_000).encode()
        val tag = WearAction("watch-qs-0003", WearActionType.START, tagId = "t-1", clientTsMs = 1_000).encode()
        for (payload in listOf(bare, project, tag)) {
            assertEquals(ActionOutcome.FORWARDED, engine.handleActionMessage(payload))
        }
        assertEquals(listOf("watch-qs-0001", "watch-qs-0002", "watch-qs-0003"), api.posted)
        val sent = api.bodies.map { org.json.JSONObject(it) }
        assertFalse(sent[0].has("project_id") || sent[0].has("tag_id") || sent[0].has("quick_activity_id"))
        assertEquals("p-1", sent[1].getString("project_id"))
        assertFalse(sent[1].has("tag_id"))
        assertEquals("t-1", sent[2].getString("tag_id"))
        // Queued offline, the ids survive the durable queue round trip.
        api.online = false
        engine.handleActionMessage(WearAction("watch-qs-0004", WearActionType.START, projectId = "p-2", tagId = "t-2", clientTsMs = 1_000).encode())
        val queued = newEngine().queue.snapshot().single()
        assertEquals("p-2", queued.projectId)
        assertEquals("t-2", queued.tagId)
    }

    @Test
    fun duplicate_client_action_id_is_never_forwarded_twice() {
        engine.handleActionMessage(action("watch-act-001"))
        assertEquals(ActionOutcome.DUPLICATE, engine.handleActionMessage(action("watch-act-001")))
        // Also across an engine (process) restart.
        assertEquals(ActionOutcome.DUPLICATE, newEngine().handleActionMessage(action("watch-act-001")))
        assertEquals(listOf("watch-act-001"), api.posted)
        // Each retry still gets the ack re-published.
        assertEquals(3, published.size)
        assertTrue(published.all { it.first.ackedActionIds.contains("watch-act-001") })
    }

    @Test
    fun offline_actions_are_queued_acked_and_replayed_in_order() {
        api.online = false
        assertEquals(ActionOutcome.QUEUED, engine.handleActionMessage(action("watch-act-001")))
        assertEquals(ActionOutcome.QUEUED, engine.handleActionMessage(action("watch-act-002", WearActionType.STOP)))
        assertTrue(flushSchedules > 0)

        val last = published.last().first
        assertTrue(last.stale)
        assertEquals(2, last.pendingPhoneActions)
        assertEquals(listOf("watch-act-001", "watch-act-002"), last.ackedActionIds)

        // Watch retries while offline: still not double-queued.
        assertEquals(ActionOutcome.DUPLICATE, engine.handleActionMessage(action("watch-act-001")))
        assertEquals(2, engine.pendingCount())

        api.online = true
        val flush = engine.flushPending()
        assertEquals(2, flush.delivered)
        assertEquals(0, flush.remaining)
        assertEquals(listOf("watch-act-001", "watch-act-002"), api.posted)
        assertFalse(published.last().first.stale)
        assertEquals(0, published.last().first.pendingPhoneActions)
    }

    @Test
    fun new_action_is_sent_after_older_queued_ones() {
        api.online = false
        engine.handleActionMessage(action("watch-act-001"))
        api.online = true
        assertEquals(ActionOutcome.FORWARDED, engine.handleActionMessage(action("watch-act-002", WearActionType.STOP)))
        assertEquals(listOf("watch-act-001", "watch-act-002"), api.posted)
    }

    @Test
    fun permanent_rejection_is_dropped_and_does_not_block_the_queue() {
        api.actionStatus = { if (it.clientActionId == "watch-act-bad") 422 else 200 }
        assertEquals(ActionOutcome.REJECTED_BY_SERVER, engine.handleActionMessage(action("watch-act-bad")))
        assertEquals(0, engine.pendingCount())
        assertEquals(ActionOutcome.FORWARDED, engine.handleActionMessage(action("watch-act-ok1")))
        assertEquals(1, api.snapshotFetches) // rejected round had no response snapshot -> GET
    }

    @Test
    fun auth_failure_keeps_actions_queued_without_retry_loop() {
        api.actionStatus = { 401 }
        assertEquals(ActionOutcome.QUEUED, engine.handleActionMessage(action("watch-act-001")))
        assertEquals(0, flushSchedules)
        assertTrue(published.last().first.stale)

        api.actionStatus = { 200 }
        assertEquals(1, engine.flushPending().delivered)
    }

    @Test
    fun missing_credentials_queue_and_serve_cached_snapshot() {
        engine.handleActionMessage(action("watch-act-001")) // caches a server snapshot
        creds = null
        assertEquals(ActionOutcome.QUEUED, engine.handleActionMessage(action("watch-act-002")))
        val snap = published.last().first
        assertTrue(snap.stale)
        assertEquals(1_000L, snap.todayTotalMs) // the cached server value
        assertEquals(1, snap.pendingPhoneActions)
    }

    @Test
    fun no_credentials_and_no_cache_never_publish_a_blank_snapshot() {
        creds = null
        assertEquals(ActionOutcome.QUEUED, engine.handleActionMessage(action("watch-act-001")))
        engine.handleRequestSync(null)
        assertTrue("a blank snapshot would wipe the watch", published.isEmpty())
        assertEquals(1, engine.pendingCount())

        // Credentials saved: the queue drains and a real snapshot goes out.
        creds = PhoneSyncCredentials("https://t.example", "tok")
        assertEquals(1, engine.flushPending().delivered)
        assertFalse(published.single().first.stale)
    }

    @Test
    fun invalid_payload_is_rejected_without_side_effects() {
        assertEquals(ActionOutcome.REJECTED_INVALID, engine.handleActionMessage("{}".toByteArray()))
        assertEquals(0, engine.pendingCount())
        assertTrue(api.posted.isEmpty())
    }

    @Test
    fun request_sync_fetches_and_publishes() {
        engine.handleRequestSync(ByteArray(0))
        assertEquals(1, api.snapshotFetches)
        assertFalse(published.single().first.stale)

        api.online = false
        engine.handleRequestSync("""{"reason":"tile"}""".toByteArray())
        assertTrue(published.last().first.stale)
    }

    @Test
    fun pushed_snapshots_never_exceed_limit() {
        val bigNames = (1..80).joinToString(",") {
            """{"id":"qa-$it","name":"${"Very long favorite name ".repeat(4)}$it","color":"#A5D3B7","icon":"play"}"""
        }
        val size = engine.pushSnapshot("""{"server_time_ms":1,"today_total_ms":2,"quick_activities":[$bigNames]}""")
        assertTrue(size < WearSyncProtocol.MAX_SNAPSHOT_BYTES)
        assertTrue(publishedSizes.all { it < WearSyncProtocol.MAX_SNAPSHOT_BYTES })
        assertTrue(published.last().first.truncated)
    }
}
