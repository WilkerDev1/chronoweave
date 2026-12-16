package dev.chronoweave.wearbridge.sync

import dev.chronoweave.wearbridge.protocol.WearAction
import dev.chronoweave.wearbridge.protocol.WearActionType
import dev.chronoweave.wearbridge.protocol.WearProtocolException
import dev.chronoweave.wearbridge.protocol.WearSnapshot
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test

/** Wave 4 «Marca este momento»: `bookmark` serialization, validation and forwarding through the phone bridge. */
class BookmarkBridgeTest {

    private class ScriptedApi : TrackerApi {
        val posted = mutableListOf<WearAction>()
        var respond: (WearAction) -> ApiResult = { ok() }

        override fun postAction(action: WearAction): ApiResult {
            posted += action
            return respond(action)
        }

        override fun fetchSnapshot(): ApiResult = ok()

        companion object {
            fun ok() = ApiResult.Success(
                200,
                """{"server_time_ms":2000,"today_total_ms":0,"active_timers":[],"quick_activities":[],"goals_summary":[]}""",
            )
        }
    }

    private lateinit var api: ScriptedApi
    private lateinit var store: InMemoryKeyValueStore
    private val published = mutableListOf<WearSnapshot>()
    private lateinit var engine: WearSyncEngine

    @Before
    fun setUp() {
        api = ScriptedApi()
        store = InMemoryKeyValueStore()
        published.clear()
        engine = WearSyncEngine(
            credentialsProvider = { PhoneSyncCredentials("https://t.example", "tok") },
            apiFactory = { api },
            queue = PendingActionQueue(store),
            dedup = ActionDeduplicator(store),
            cache = SnapshotCache(store),
            publisher = SnapshotPublisher { bytes, _ -> published += WearSnapshot.decode(bytes) },
            scheduler = RetryScheduler { },
            clock = Clock { 1_000L },
        )
    }

    private val canonical =
        """{"action":"bookmark","entry_client_ref":"start-42","client_action_id":"mark-0073","client_ts_ms":1797424920000}"""

    @Test
    fun canonical_bookmark_by_client_ref_round_trips() {
        val a = WearAction.decode(canonical.toByteArray())
        assertEquals(WearActionType.BOOKMARK, a.action)
        assertEquals("start-42", a.entryClientRef)
        assertEquals(null, a.entryId)
        val json = JSONObject(String(a.encode()))
        assertEquals("bookmark", json.getString("action"))
        assertEquals("start-42", json.getString("entry_client_ref"))
        assertEquals(1797424920000L, json.getLong("client_ts_ms"))
        for (absent in listOf("entry_id", "quick_activity_id", "project_id", "tag_id", "adjust_delta_secs", "focus_target_secs")) {
            assertFalse("$absent must be omitted", json.has(absent))
        }
    }

    @Test
    fun bookmark_by_entry_id_serializes_exactly_the_contract_keys() {
        val id = "0f8fad5b-d9cb-469f-a165-70867728950e"
        val json = JSONObject(String(WearAction("mark-0001", WearActionType.BOOKMARK, entryId = id, clientTsMs = 1797424920000L).encode()))
        assertEquals(setOf("client_action_id", "action", "entry_id", "client_ts_ms"), json.keys().asSequence().toSet())
        assertEquals(id, json.getString("entry_id"))
    }

    @Test
    fun bookmark_requires_exactly_one_entry_reference_and_no_other_target() {
        fun invalid(a: WearAction) = try {
            a.validate(); fail("expected rejection: $a")
        } catch (_: WearProtocolException) {
        }
        val base = WearAction("mark-0001", WearActionType.BOOKMARK, entryId = "e-1", clientTsMs = 1_000L)
        invalid(base.copy(entryId = null))
        invalid(base.copy(entryClientRef = "start-42"))
        invalid(base.copy(quickActivityId = "qa-1"))
        invalid(base.copy(projectId = "p-1"))
        invalid(base.copy(tagId = "t-1"))
        invalid(base.copy(adjustDeltaSecs = 60))
        invalid(base.copy(focusTargetSecs = 60))
        base.validate()
        base.copy(entryId = null, entryClientRef = "start-42").validate()
    }

    @Test
    fun unknown_text_field_from_a_client_is_never_forwarded() {
        val raw = """{"action":"bookmark","entry_id":"e-1","client_action_id":"mark-0002","client_ts_ms":1000,"note":"free text"}"""
        val a = WearAction.decode(raw.toByteArray())
        assertFalse(a.toJson().has("note"))
    }

    @Test
    fun bookmark_is_forwarded_in_queue_order_after_start_and_adjust_and_before_stop() {
        val msgs = listOf(
            WearAction("start-0042", WearActionType.START, clientTsMs = 1_000L),
            WearAction("adj-00001", WearActionType.ADJUST, entryClientRef = "start-0042", adjustDeltaSecs = 60, clientTsMs = 1_100L),
            WearAction("mark-0001", WearActionType.BOOKMARK, entryClientRef = "start-0042", clientTsMs = 1_200L),
            WearAction("stop-0001", WearActionType.STOP, entryClientRef = "start-0042", clientTsMs = 1_300L),
        )
        for (m in msgs) assertEquals(ActionOutcome.FORWARDED, engine.handleActionMessage(m.encode()))
        assertEquals(listOf("start-0042", "adj-00001", "mark-0001", "stop-0001"), api.posted.map { it.clientActionId })
        assertEquals("bookmark", api.posted[2].toJson().getString("action"))
    }

    @Test
    fun old_server_rejecting_bookmark_drops_it_once_acks_it_and_keeps_the_queue_flowing() {
        api.respond = { a ->
            if (a.action == WearActionType.BOOKMARK) {
                ApiResult.HttpError(400, """{"error":{"code":"bad_request","message":"action: unknown variant `bookmark`"}}""")
            } else {
                ScriptedApi.ok()
            }
        }
        val mark = WearAction("mark-0001", WearActionType.BOOKMARK, entryId = "e-1", clientTsMs = 1_000L).encode()
        assertEquals(ActionOutcome.REJECTED_UNSUPPORTED, engine.handleActionMessage(mark))
        assertEquals(0, engine.pendingCount())
        // Acked to the watch so it never resends; a resend is a duplicate and is not forwarded again.
        assertTrue("mark-0001" in published.last().ackedActionIds)
        assertEquals(ActionOutcome.DUPLICATE, engine.handleActionMessage(mark))
        assertEquals(1, api.posted.count { it.clientActionId == "mark-0001" })
        // The next action is unaffected.
        val stop = WearAction("stop-0001", WearActionType.STOP, entryId = "e-1", clientTsMs = 1_100L).encode()
        assertEquals(ActionOutcome.FORWARDED, engine.handleActionMessage(stop))
    }

    @Test
    fun current_server_validation_422_is_a_plain_rejection_not_incompatibility() {
        api.respond = { ApiResult.HttpError(422, """{"error":{"code":"validation_failed","message":"timer is paused"}}""") }
        val mark = WearAction("mark-0003", WearActionType.BOOKMARK, entryId = "e-1", clientTsMs = 1_000L).encode()
        assertEquals(ActionOutcome.REJECTED_BY_SERVER, engine.handleActionMessage(mark))
        assertEquals(0, engine.pendingCount())
    }

    @Test
    fun unsupported_detection_only_matches_unknown_actions() {
        assertTrue(ApiResult.HttpError(400, "").isUnsupportedAction)
        assertTrue(ApiResult.HttpError(422, "unknown variant `bookmark`").isUnsupportedAction)
        assertFalse(ApiResult.HttpError(422, "outside the allowed window").isUnsupportedAction)
        assertFalse(ApiResult.HttpError(404, "unknown variant").isUnsupportedAction)
        assertFalse(ApiResult.Success(200, "").isUnsupportedAction)
    }
}
