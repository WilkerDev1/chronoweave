package dev.chronoweave.wearbridge.sync

import dev.chronoweave.wearbridge.protocol.CanonicalContractTest
import dev.chronoweave.wearbridge.protocol.WearAction
import dev.chronoweave.wearbridge.protocol.WearActionType
import dev.chronoweave.wearbridge.protocol.WearSnapshot
import dev.chronoweave.wearbridge.protocol.WearSyncProtocol
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.IOException

/** W1 through the phone bridge: new actions, `rejected_action_ids`, `wear_caps` gating, offline queue replay. */
class FlagshipBridgeTest {

    private class Server : TrackerApi {
        val bodies = mutableListOf<JSONObject>()
        var online = true
        var caps: Int? = 3
        var respond: (WearAction) -> ApiResult? = { null }

        fun snapshot(): String {
            val root = JSONObject(CanonicalContractTest.FLAGSHIP_SNAPSHOT)
            root.remove("acked_action_ids")
            root.remove("rejected_action_ids")
            if (caps == null) root.remove("wear_caps") else root.put("wear_caps", caps)
            return root.toString()
        }

        override fun postAction(action: WearAction): ApiResult {
            if (!online) return ApiResult.NetworkError(IOException("offline"))
            respond(action)?.let { return it }
            bodies += action.toJson()
            return ApiResult.Success(200, snapshot())
        }

        override fun fetchSnapshot(): ApiResult =
            if (online) ApiResult.Success(200, snapshot()) else ApiResult.NetworkError(IOException("offline"))
    }

    private lateinit var server: Server
    private lateinit var store: InMemoryKeyValueStore
    private val published = mutableListOf<WearSnapshot>()
    private val publishedBytes = mutableListOf<Int>()
    private var creds: PhoneSyncCredentials? = PhoneSyncCredentials("https://t.example", "tok")
    private var now = 1_797_426_000_000L
    private lateinit var engine: WearSyncEngine

    @Before
    fun setUp() {
        server = Server()
        store = InMemoryKeyValueStore()
        published.clear(); publishedBytes.clear()
        creds = PhoneSyncCredentials("https://t.example", "tok")
        engine = newEngine()
    }

    private fun newEngine() = WearSyncEngine(
        credentialsProvider = { creds },
        apiFactory = { server },
        queue = PendingActionQueue(store),
        dedup = ActionDeduplicator(store, clock = { now }),
        cache = SnapshotCache(store),
        publisher = SnapshotPublisher { bytes, _ ->
            publishedBytes += bytes.size
            published += WearSnapshot.decode(bytes)
        },
        scheduler = RetryScheduler { },
        clock = Clock { now },
        rejections = RejectionLog(store, clock = { now }),
    )

    @Test
    fun spec_edit_actions_are_forwarded_verbatim_and_acked() {
        for (body in CanonicalContractTest.SPEC_EDIT_ACTIONS) {
            assertEquals(ActionOutcome.FORWARDED, engine.handleActionMessage(body.toByteArray()))
        }
        assertEquals(4, server.bodies.size)
        for ((sent, body) in server.bodies.zip(CanonicalContractTest.SPEC_EDIT_ACTIONS)) {
            val original = JSONObject(body)
            for (key in original.keys()) assertEquals(key, original.get(key).toString(), sent.get(key).toString())
            assertEquals(original.length(), sent.length())
        }
        val last = published.last()
        assertEquals(listOf("a1", "a2", "a3", "a4"), last.ackedActionIds)
        assertTrue(last.rejectedActionIds.isEmpty())
        // The server's flagship fields reach the watch intact.
        assertEquals(3, last.wearCaps)
        assertNotNull(last.hilo)
        assertEquals(7L, last.activeTimers[0].revision)
        assertTrue(publishedBytes.all { it <= 4095 })
    }

    @Test
    fun quick_start_forwards_project_and_tag_together() {
        val start = WearAction("qs-0001", WearActionType.START, clientTsMs = now, projectId = "p-1", tagId = "t-1")
        engine.handleActionMessage(start.encode())
        val sent = server.bodies.single()
        assertEquals("p-1", sent.getString("project_id"))
        assertEquals("t-1", sent.getString("tag_id"))
    }

    @Test
    fun permanent_rejections_are_reported_apart_from_acks() {
        server.respond = { a ->
            when (a.clientActionId) {
                "a3" -> ApiResult.HttpError(409, """{"error":{"code":"conflict"}}""")
                "a2" -> ApiResult.HttpError(422, """{"error":{"code":"validation"}}""")
                else -> null
            }
        }
        val outcomes = CanonicalContractTest.SPEC_EDIT_ACTIONS.map { engine.handleActionMessage(it.toByteArray()) }
        assertEquals(
            listOf(ActionOutcome.FORWARDED, ActionOutcome.REJECTED_BY_SERVER, ActionOutcome.REJECTED_BY_SERVER, ActionOutcome.FORWARDED),
            outcomes,
        )
        val last = published.last()
        assertEquals(listOf("a2", "a3"), last.rejectedActionIds)
        // Independent actions keep flowing; the transport ack is still sent so older watches stop resending.
        assertEquals(listOf("a1", "a4"), server.bodies.map { it.getString("client_action_id") })
        assertTrue(last.ackedActionIds.containsAll(listOf("a1", "a2", "a3", "a4")))
        // A resend of a rejected gesture is never forwarded again and stays rejected.
        assertEquals(ActionOutcome.DUPLICATE, engine.handleActionMessage(CanonicalContractTest.SPEC_EDIT_ACTIONS[2].toByteArray()))
        assertEquals(2, server.bodies.size)
        assertTrue("a3" in published.last().rejectedActionIds)
        // Rejections survive a process restart and are cleared on sign-out.
        val restarted = newEngine()
        restarted.handleRequestSync(null)
        assertEquals(listOf("a2", "a3"), published.last().rejectedActionIds)
        restarted.rejections.clear()
        restarted.handleRequestSync(null)
        assertTrue(published.last().rejectedActionIds.isEmpty())
    }

    @Test
    fun older_server_without_edit_actions_rejects_them_as_unsupported() {
        server.caps = null
        server.respond = { a ->
            if (a.action.isEdit) ApiResult.HttpError(422, "Failed to deserialize the JSON body: unknown variant `note`") else null
        }
        val note = CanonicalContractTest.SPEC_EDIT_ACTIONS[3].toByteArray()
        assertEquals(ActionOutcome.REJECTED_UNSUPPORTED, engine.handleActionMessage(note))
        val last = published.last()
        assertEquals(listOf("a4"), last.rejectedActionIds)
        // No capability published for a server that does not advertise one.
        assertNull(last.wearCaps)
    }

    @Test
    fun invalid_payload_with_a_usable_id_is_reported_as_rejected() {
        val tooLong = """{"action":"note","client_action_id":"n-long","client_ts_ms":1,"entry_client_ref":"s1","text":"${"x".repeat(241)}"}"""
        assertEquals(ActionOutcome.REJECTED_INVALID, engine.handleActionMessage(tooLong.toByteArray()))
        assertTrue(server.bodies.isEmpty())
        assertEquals(listOf("n-long"), published.last().rejectedActionIds)
        // Without any id there is nothing to report.
        assertEquals(ActionOutcome.REJECTED_INVALID, engine.handleActionMessage("{}".toByteArray()))
    }

    @Test
    fun wear_caps_are_masked_and_only_published_with_a_server_to_forward_to() {
        server.caps = 7 // a future bit the bridge does not know
        engine.handleRequestSync(null)
        assertEquals(3, published.last().wearCaps)
        server.caps = 1
        engine.handleRequestSync(null)
        assertEquals(1, published.last().wearCaps)
        // Signed out: the cached snapshot is served without capabilities (edits would only pile up).
        creds = null
        engine.handleRequestSync(null)
        assertNull(published.last().wearCaps)
        // A local (signed-out) phone push claiming caps is not trusted either.
        engine.pushSnapshot(server.snapshot().let { JSONObject(it).put("stale", true).toString() })
        assertNull(published.last().wearCaps)
    }

    @Test
    fun two_hour_offline_chain_survives_restart_and_replays_with_original_times() {
        engine.handleRequestSync(null) // caches the server snapshot (wear_caps 3)
        server.online = false
        val t0 = now
        val chain = listOf(
            WearAction("off-start", WearActionType.START, clientTsMs = t0),
            WearAction("off-adj", WearActionType.ADJUST, clientTsMs = t0 + 60_000, entryClientRef = "off-start", adjustDeltaSecs = 300),
            WearAction("off-proj", WearActionType.ASSIGN, clientTsMs = t0 + 120_000, entryClientRef = "off-start", projectId = "p-1"),
            WearAction("off-tag", WearActionType.ASSIGN, clientTsMs = t0 + 180_000, entryClientRef = "off-start", addTagId = "t-1"),
            WearAction("off-title", WearActionType.TITLE, clientTsMs = t0 + 240_000, entryClientRef = "off-start", text = "Replanteo"),
            WearAction("off-mark", WearActionType.BOOKMARK, clientTsMs = t0 + 1_800_000, entryClientRef = "off-start", offline = true),
            WearAction("off-note", WearActionType.NOTE, clientTsMs = t0 + 1_860_000, entryClientRef = "off-start", text = "Estaca 3"),
            WearAction("off-pause", WearActionType.PAUSE, clientTsMs = t0 + 5_400_000, entryClientRef = "off-start"),
            WearAction("off-stop", WearActionType.STOP, clientTsMs = t0 + 6_000_000, entryClientRef = "off-start"),
        )
        for (a in chain) {
            now = a.clientTsMs
            assertEquals(ActionOutcome.QUEUED, engine.handleActionMessage(a.encode()))
        }
        assertEquals(chain.size, engine.pendingCount())
        assertTrue(published.last().stale)

        // Process restart, then the phone gets internet back two hours later.
        now = t0 + 7_200_000
        val restarted = newEngine()
        assertEquals(chain.size, restarted.pendingCount())
        server.online = true
        val flush = restarted.flushPending()
        assertEquals(chain.size, flush.delivered)
        assertEquals(chain.map { it.clientActionId }, server.bodies.map { it.getString("client_action_id") })
        for ((sent, a) in server.bodies.zip(chain)) {
            // Original time and every edit field survive the queue.
            assertEquals(a.clientTsMs, sent.getLong("client_ts_ms"))
            assertEquals(a.toJson().put("offline", true).toString().length, sent.toString().length)
            // Older than the 10-minute window: replayed as offline (server advertises bit 1).
            val age = now - a.clientTsMs
            assertEquals(a.clientActionId, age > WearSyncProtocol.CLIENT_TS_WINDOW_MS || a.offline == true, sent.optBoolean("offline", false))
        }
        assertEquals("Replanteo", server.bodies[4].getString("text"))
        assertEquals("p-1", server.bodies[2].getString("project_id"))
        assertEquals("t-1", server.bodies[3].getString("add_tag_id"))
        assertEquals(0, restarted.pendingCount())
    }

    @Test
    fun without_the_offline_capability_queued_gestures_travel_unchanged() {
        server.caps = 1
        engine.handleRequestSync(null)
        server.online = false
        engine.handleActionMessage(WearAction("old-start", WearActionType.START, clientTsMs = now).encode())
        now += 7_200_000
        server.online = true
        engine.flushPending()
        assertFalse(server.bodies.single().has("offline"))
    }
}
