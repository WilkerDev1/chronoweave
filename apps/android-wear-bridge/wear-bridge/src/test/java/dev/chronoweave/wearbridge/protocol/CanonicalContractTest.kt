package dev.chronoweave.wearbridge.protocol

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Canonical Wear wire contract shared by `tracker-server`, this bridge and `apps/wear-os`.
 * The same fixtures live in `apps/wear-os/app/src/test/.../CanonicalContractTest.kt`;
 * keep them byte-for-byte identical.
 */
class CanonicalContractTest {

    @Test
    fun identity_and_paths_match_contract() {
        assertEquals("chronoweave_phone_app", WearSyncProtocol.CAPABILITY_PHONE_APP)
        assertEquals("chronoweave_wear_app", WearSyncProtocol.CAPABILITY_WATCH_APP)
        assertEquals("/chronoweave/snapshot", WearSyncProtocol.PATH_SNAPSHOT)
        assertEquals("/chronoweave/action", WearSyncProtocol.PATH_ACTION)
        assertEquals("/chronoweave/request_sync", WearSyncProtocol.PATH_REQUEST_SYNC)
        assertEquals("/chronoweave/pair_config", WearSyncProtocol.PATH_PAIR_CONFIG)
        assertEquals("snapshot_json", WearSyncProtocol.DATA_KEY_SNAPSHOT_JSON)
        assertEquals("/api/v1/wear/action", WearSyncProtocol.HTTP_ACTION)
        assertEquals("/api/v1/wear/snapshot", WearSyncProtocol.HTTP_SNAPSHOT)
        assertEquals("/api/v1/auth/wear-pair/exchange", WearSyncProtocol.HTTP_PAIR_EXCHANGE)
        assertEquals("Idempotency-Key", WearSyncProtocol.HEADER_IDEMPOTENCY_KEY)
        assertEquals(4096, WearSyncProtocol.MAX_SNAPSHOT_BYTES)
    }

    @Test
    fun canonical_snapshot_parses_every_field() {
        val s = WearSnapshot.decode(CANONICAL_SNAPSHOT)
        assertEquals(1_765_800_000_000, s.serverTimeMs)
        assertEquals(5_400_000L, s.todayTotalMs)
        assertEquals(21_600_000L, s.dailyGoalTargetMs)
        val t = s.activeTimers.single()
        assertEquals("11111111-1111-4111-8111-111111111111", t.entryId)
        assertEquals("Deep Work", t.name)
        assertEquals("#943B20", t.color)
        assertEquals(TimerRunState.RUNNING, t.state)
        assertEquals(1_200_000L, t.elapsedMs)
        assertEquals(600_000L, t.accumulatedMs)
        assertEquals(1_765_799_400_000, t.runningSinceMs)
        assertEquals("22222222-2222-4222-8222-222222222222", t.quickActivityId)
        assertEquals("watch-start-0001", t.clientRef)
        val qa = s.quickActivities.single()
        assertEquals(QuickActivitySummary("22222222-2222-4222-8222-222222222222", "Deep Work", "#943B20", "target"), qa)
        assertEquals(GoalSummary("33333333-3333-4333-8333-333333333333", "Meta diaria", 5_400_000, 21_600_000, "on_track"), s.goalsSummary.single())
        assertEquals(listOf("action-id-1"), s.ackedActionIds)
        assertFalse(s.stale)
        assertEquals(0, s.pendingPhoneActions)
        // Re-encoding keeps the canonical shape and stays bounded.
        val bytes = s.encodeBounded()
        assertTrue(bytes.size < WearSyncProtocol.MAX_SNAPSHOT_BYTES)
        assertEquals(s, WearSnapshot.decode(bytes))
        val json = JSONObject(String(bytes, Charsets.UTF_8))
        for (key in listOf("v", "server_time_ms", "today_total_ms", "daily_goal_target_ms", "active_timers",
            "quick_activities", "goals_summary", "acked_action_ids", "stale", "pending_phone_actions")) {
            assertTrue("missing $key", json.has(key))
        }
        assertTrue(json.getJSONArray("goals_summary").getJSONObject(0).has("actual_ms"))
    }

    @Test
    fun minimal_snapshot_tolerates_omitted_optional_fields() {
        val s = WearSnapshot.decode(MINIMAL_SNAPSHOT)
        assertTrue(s.ackedActionIds.isEmpty())
        assertFalse(s.stale)
        assertEquals(0, s.pendingPhoneActions)
        assertNull(s.dailyGoalTargetMs)
        val t = s.activeTimers.single()
        assertNull(t.clientRef)
        assertEquals(TimerRunState.PAUSED, t.state)
        assertEquals(90_000L, t.elapsedMs)
    }

    @Test
    fun server_compact_timer_shape_is_tolerated() {
        // tracker-server's earlier compact shape: id/title/color, no elapsed_ms.
        val raw = """{"server_time_ms":1000000,"today_total_ms":0,"active_timers":[
            |{"id":"e-1","title":"Reading","color":"#FFAF91","state":"running","accumulated_ms":5000,"running_since_ms":990000}],
            |"quick_activities":[]}""".trimMargin()
        val t = WearSnapshot.decode(raw).activeTimers.single()
        assertEquals("e-1", t.entryId)
        assertEquals("Reading", t.name)
        assertEquals(15_000L, t.elapsedMs)
    }

    @Test
    fun legacy_bridge_keys_are_still_read() {
        val raw = """{"server_time_ms":1,"phone_pending_actions":3,"goals_summary":[{"id":"g","name":"G","period":"weekly","progress_ms":7,"target_ms":9}]}"""
        val s = WearSnapshot.decode(raw)
        assertEquals(3, s.pendingPhoneActions)
        assertEquals(7L, s.goalsSummary.single().actualMs)
    }

    @Test
    fun canonical_action_parses_and_round_trips() {
        val a = WearAction.decode(CANONICAL_ACTION.toByteArray())
        assertEquals("watch-start-0001", a.clientActionId)
        assertEquals(WearActionType.START, a.action)
        assertEquals("22222222-2222-4222-8222-222222222222", a.quickActivityId)
        assertEquals(1_500L, a.focusTargetSecs)
        assertEquals(1_765_800_000_000, a.clientTsMs)
        assertEquals(a, WearAction.decode(a.encode()))
    }

    @Test
    fun offline_entry_is_addressed_by_entry_client_ref() {
        val a = WearAction.decode(OFFLINE_PAUSE_ACTION.toByteArray())
        assertNull(a.entryId)
        assertEquals("watch-start-0001", a.entryClientRef)
        val json = JSONObject(String(a.encode(), Charsets.UTF_8))
        assertEquals("watch-start-0001", json.getString("entry_client_ref"))
        assertFalse(json.has("entry_id"))
        // Adjust on an offline entry is valid too; focus target only travels with START.
        WearAction("watch-adj-00001", WearActionType.ADJUST, adjustDeltaSecs = 300, clientTsMs = 1, entryClientRef = "watch-start-0001").validate()
        try {
            a.copy(focusTargetSecs = 60).validate()
            throw AssertionError("focus_target_secs on pause must be rejected")
        } catch (expected: WearProtocolException) {
        }
    }

    companion object {
        const val CANONICAL_SNAPSHOT = """{
  "v": 1,
  "server_time_ms": 1765800000000,
  "today_total_ms": 5400000,
  "daily_goal_target_ms": 21600000,
  "active_timers": [
    {
      "entry_id": "11111111-1111-4111-8111-111111111111",
      "name": "Deep Work",
      "color": "#943B20",
      "state": "running",
      "elapsed_ms": 1200000,
      "accumulated_ms": 600000,
      "running_since_ms": 1765799400000,
      "quick_activity_id": "22222222-2222-4222-8222-222222222222",
      "client_ref": "watch-start-0001"
    }
  ],
  "quick_activities": [
    { "id": "22222222-2222-4222-8222-222222222222", "name": "Deep Work", "color": "#943B20", "icon": "target" }
  ],
  "goals_summary": [
    { "id": "33333333-3333-4333-8333-333333333333", "name": "Meta diaria", "actual_ms": 5400000, "target_ms": 21600000, "pacing": "on_track" }
  ],
  "acked_action_ids": ["action-id-1"],
  "stale": false,
  "pending_phone_actions": 0
}"""

        const val MINIMAL_SNAPSHOT = """{
  "v": 1,
  "server_time_ms": 1765800000000,
  "today_total_ms": 0,
  "active_timers": [
    { "entry_id": "e-2", "name": "Email", "color": "#A5D3B7", "state": "paused", "elapsed_ms": 90000 }
  ],
  "quick_activities": [],
  "goals_summary": []
}"""

        const val CANONICAL_ACTION = """{
  "client_action_id": "watch-start-0001",
  "action": "start",
  "quick_activity_id": "22222222-2222-4222-8222-222222222222",
  "focus_target_secs": 1500,
  "client_ts_ms": 1765800000000
}"""

        const val OFFLINE_PAUSE_ACTION = """{
  "client_action_id": "watch-pause-0002",
  "action": "pause",
  "entry_client_ref": "watch-start-0001",
  "client_ts_ms": 1765800060000
}"""
    }
}
