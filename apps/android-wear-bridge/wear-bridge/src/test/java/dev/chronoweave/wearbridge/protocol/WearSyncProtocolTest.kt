package dev.chronoweave.wearbridge.protocol

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class WearSyncProtocolTest {

    private fun assertRejects(block: () -> Unit) {
        try {
            block()
            fail("expected WearProtocolException")
        } catch (expected: WearProtocolException) {
        }
    }

    @Test
    fun paths_match_contract() {
        assertEquals("/chronoweave/snapshot", WearSyncProtocol.PATH_SNAPSHOT)
        assertEquals("/chronoweave/action", WearSyncProtocol.PATH_ACTION)
        assertEquals("/chronoweave/request_sync", WearSyncProtocol.PATH_REQUEST_SYNC)
        assertEquals("/chronoweave/pair_config", WearSyncProtocol.PATH_PAIR_CONFIG)
    }

    @Test
    fun every_action_type_round_trips() {
        val actions = listOf(
            WearAction("act-start-0001", WearActionType.START, quickActivityId = "qa-1", clientTsMs = 1_700_000_000_000),
            WearAction("act-pause-0001", WearActionType.PAUSE, entryId = "e-1", clientTsMs = 1_700_000_000_001),
            WearAction("act-resume-001", WearActionType.RESUME, entryId = "e-1", clientTsMs = 1_700_000_000_002),
            WearAction("act-stop-00001", WearActionType.STOP, entryId = "e-1", clientTsMs = 1_700_000_000_003),
            WearAction("act-adjust-001", WearActionType.ADJUST, entryId = "e-1", adjustDeltaSecs = -300, clientTsMs = 1_700_000_000_004),
        )
        for (a in actions) assertEquals(a, WearAction.decode(a.encode()))
    }

    @Test
    fun action_uses_snake_case_wire_keys() {
        val json = JSONObject(String(
            WearAction("abcdefgh-1234", WearActionType.ADJUST, entryId = "e-9", adjustDeltaSecs = 600, clientTsMs = 42).encode(),
            Charsets.UTF_8,
        ))
        assertEquals("abcdefgh-1234", json.getString("client_action_id"))
        assertEquals("adjust", json.getString("action"))
        assertEquals("e-9", json.getString("entry_id"))
        assertEquals(600L, json.getLong("adjust_delta_secs"))
        assertEquals(42L, json.getLong("client_ts_ms"))
        assertFalse(json.has("quick_activity_id"))
    }

    @Test
    fun decoding_tolerates_unknown_keys_and_nulls() {
        val raw = """{"client_action_id":"watch-0000001","action":"start","quick_activity_id":"qa",
            |"entry_id":null,"client_ts_ms":5,"future_field":{"x":1}}""".trimMargin()
        val a = WearAction.decode(raw.toByteArray())
        assertEquals(WearActionType.START, a.action)
        assertNull(a.entryId)
    }

    @Test
    fun invalid_actions_are_rejected() {
        val ok = WearAction("valid-id-0001", WearActionType.PAUSE, entryId = "e", clientTsMs = 1)
        // Ids are 1..64 of [A-Za-z0-9_-] (the spec's own examples use `a1`, `s1`).
        assertRejects { ok.copy(clientActionId = "").validate() }
        assertRejects { ok.copy(clientActionId = "x".repeat(65)).validate() }
        assertRejects { ok.copy(clientActionId = "has space 123").validate() }
        assertRejects { ok.copy(entryId = null).validate() }
        assertRejects { ok.copy(clientTsMs = 0).validate() }
        assertRejects { ok.copy(adjustDeltaSecs = 5).validate() }
        // A bare START is a free Quick Start; project/tag only travel with START.
        ok.copy(action = WearActionType.START, entryId = null).validate()
        assertRejects { ok.copy(projectId = "p1").validate() }
        assertRejects { ok.copy(tagId = "").validate() }
        assertRejects { ok.copy(action = WearActionType.ADJUST, adjustDeltaSecs = 0).validate() }
        assertRejects { ok.copy(action = WearActionType.ADJUST, adjustDeltaSecs = 90_000).validate() }
        assertRejects { WearAction.decode("""{"client_action_id":"valid-id-0001","action":"explode","entry_id":"e","client_ts_ms":1}""".toByteArray()) }
        assertRejects { WearAction.decode("not json".toByteArray()) }
        assertRejects { WearAction.decode("""{"action":"pause","entry_id":"e","client_ts_ms":1}""".toByteArray()) }
        assertRejects { WearAction.decode(ByteArray(WearSyncProtocol.MAX_ACTION_BYTES + 1) { 'a'.code.toByte() }) }
    }

    @Test
    fun request_sync_accepts_empty_and_json_bodies() {
        assertEquals(RequestSync(), RequestSync.decode(null))
        assertEquals(RequestSync(), RequestSync.decode(ByteArray(0)))
        val r = RequestSync("tile", 77)
        assertEquals(r, RequestSync.decode(r.encode()))
    }

    @Test
    fun pair_config_round_trips_and_redacts() {
        val cfg = PairConfig("https://tracker.example.org", "123456", PairCredentialKind.PAIRING_CODE, 1_000, 301_000)
        val back = PairConfig.decode(cfg.encode())
        assertEquals(cfg, back)
        assertFalse(back.isExpired(300_999))
        assertTrue(back.isExpired(301_000))
        assertFalse(back.toString().contains("123456"))
        assertEquals(PairCredentialKind.PAIRING_CODE, PairCredentialKind.infer("004219"))
        assertEquals(PairCredentialKind.SCOPED_TOKEN, PairCredentialKind.infer("cwt_abcdefghijklmnop"))
        assertRejects { cfg.copy(credential = "12345").validate() }
        assertRejects { cfg.copy(kind = PairCredentialKind.SCOPED_TOKEN, credential = "short").validate() }
        assertRejects { cfg.copy(expiresAtMs = 1_000).validate() }
    }

    @Test
    fun snapshot_round_trips() {
        val s = WearSnapshot(
            serverTimeMs = 1_765_800_000_000,
            todayTotalMs = 5_400_000,
            dailyGoalTargetMs = 28_800_000,
            activeTimers = listOf(
                ActiveTimer("e-1", "Reading", TimerRunState.RUNNING, 1_440_000, "#FFAF91", "qa-1"),
                ActiveTimer("e-2", "Email", TimerRunState.PAUSED, 60_000),
            ),
            quickActivities = listOf(QuickActivitySummary("qa-1", "Reading", "#FFAF91", "book")),
            goalsSummary = listOf(GoalSummary("g-1", "Deep work", 3_600_000, 72_000_000, "behind")),
            ackedActionIds = listOf("act-0000001"),
            pendingPhoneActions = 2,
            stale = true,
        )
        assertEquals(s, WearSnapshot.decode(s.encodeBounded()))
    }

    @Test
    fun snapshot_accepts_server_wrapper_and_ignores_unknown_fields() {
        val raw = """{"snapshot":{"server_time_ms":10,"today_total_ms":20,"daily_goal_target_ms":null,
            |"active_timers":[{"entry_id":"e","name":"N","state":"running","elapsed_ms":5,"extra":true}],
            |"quick_activities":[],"goals_summary":[],"server_only":"x"},"duplicate":false}""".trimMargin()
        val s = WearSnapshot.decode(raw)
        assertEquals(10L, s.serverTimeMs)
        assertNull(s.dailyGoalTargetMs)
        assertEquals(TimerRunState.RUNNING, s.activeTimers.single().state)
    }

    @Test
    fun snapshot_without_server_time_is_rejected() {
        assertRejects { WearSnapshot.decode("""{"today_total_ms":1}""") }
    }
}
