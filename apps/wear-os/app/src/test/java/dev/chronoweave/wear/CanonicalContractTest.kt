package dev.chronoweave.wear

import dev.chronoweave.wear.data.GoalPeriod
import dev.chronoweave.wear.data.Pacing
import dev.chronoweave.wear.data.PendingWearAction
import dev.chronoweave.wear.data.SyncChannel
import dev.chronoweave.wear.data.TimerState
import dev.chronoweave.wear.data.WearActionType
import dev.chronoweave.wear.data.WearQuickActivity
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.data.WearTimer
import dev.chronoweave.wear.sync.ActionRequestDto
import dev.chronoweave.wear.sync.PairConfigDto
import dev.chronoweave.wear.sync.Reconciler
import dev.chronoweave.wear.sync.SyncEngine
import dev.chronoweave.wear.sync.WearProtocol
import dev.chronoweave.wear.sync.WireJson
import dev.chronoweave.wear.sync.parseSnapshotEnvelope
import dev.chronoweave.wear.sync.toRequest
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.long
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File

/**
 * Canonical Wear wire contract shared by `tracker-server`, the phone bridge and this watch app.
 * The fixtures below are byte-for-byte identical to
 * `apps/android-wear-bridge/wear-bridge/src/test/.../protocol/CanonicalContractTest.kt` (checked below).
 */
class CanonicalContractTest {

    @Test
    fun identity_and_paths_match_contract() {
        assertEquals("chronoweave_phone_app", WearProtocol.CAPABILITY_PHONE_APP)
        assertEquals("chronoweave_wear_app", WearProtocol.CAPABILITY_WATCH_APP)
        assertEquals("/chronoweave/snapshot", WearProtocol.PATH_SNAPSHOT)
        assertEquals("/chronoweave/action", WearProtocol.PATH_ACTION)
        assertEquals("/chronoweave/request_sync", WearProtocol.PATH_REQUEST_SYNC)
        assertEquals("/chronoweave/pair_config", WearProtocol.PATH_PAIR_CONFIG)
        assertEquals("snapshot_json", WearProtocol.DATA_KEY_SNAPSHOT_JSON)
        assertEquals("/api/v1/wear/action", WearProtocol.HTTP_ACTION)
        assertEquals("/api/v1/wear/snapshot", WearProtocol.HTTP_SNAPSHOT)
        assertEquals("/api/v1/auth/wear-pair/exchange", WearProtocol.HTTP_PAIR_EXCHANGE)
        assertEquals("Idempotency-Key", WearProtocol.HEADER_IDEMPOTENCY_KEY)
        assertEquals(4096, WearProtocol.MAX_SNAPSHOT_BYTES)
    }

    @Test
    fun watch_declares_the_capability_the_phone_looks_for() {
        val xml = File("src/main/res/values/wear.xml").readText()
        assertTrue(xml.contains("<item>${WearProtocol.CAPABILITY_WATCH_APP}</item>"))
        val gradle = File("build.gradle.kts").readText()
        assertTrue("applicationId must match the phone app", gradle.contains("applicationId = \"dev.chronoweave.tracker\""))
    }

    @Test
    fun fixtures_and_capabilities_match_the_phone_bridge() {
        val bridge = File("../../android-wear-bridge/wear-bridge")
        assumeTrue("phone bridge not checked out next to wear-os", bridge.isDirectory)
        val bridgeTest = File(bridge, "src/test/java/dev/chronoweave/wearbridge/protocol/CanonicalContractTest.kt").readText()
        for (fixture in listOf(CANONICAL_SNAPSHOT, MINIMAL_SNAPSHOT, CANONICAL_ACTION, OFFLINE_PAUSE_ACTION)) {
            assertTrue("fixture drifted from the bridge copy", bridgeTest.contains(fixture))
        }
        val bridgeXml = File(bridge, "src/main/res/values/wear.xml").readText()
        assertTrue(bridgeXml.contains("<item>${WearProtocol.CAPABILITY_PHONE_APP}</item>"))
        val bridgeProtocol = File(bridge, "src/main/java/dev/chronoweave/wearbridge/protocol/WearSyncProtocol.kt").readText()
        assertTrue(bridgeProtocol.contains("CAPABILITY_WATCH_APP = \"${WearProtocol.CAPABILITY_WATCH_APP}\""))
        assertTrue(bridgeProtocol.contains("DATA_KEY_SNAPSHOT_JSON = \"${WearProtocol.DATA_KEY_SNAPSHOT_JSON}\""))
    }

    @Test
    fun canonical_snapshot_parses_every_field() {
        val s = parseSnapshotEnvelope(CANONICAL_SNAPSHOT)!!
        assertEquals(1, s.v)
        assertEquals(1_765_800_000_000, s.serverTimeMs)
        assertEquals(5_400_000L, s.todayTotalMs)
        assertEquals(21_600_000L, s.dailyGoalTargetMs)
        val t = s.activeTimers.single()
        assertEquals("11111111-1111-4111-8111-111111111111", t.entryId)
        assertEquals("Deep Work", t.name)
        assertEquals("#943B20", t.color)
        assertTrue(t.isRunning)
        assertEquals(1_200_000L, t.elapsedMs)
        assertEquals(600_000L, t.accumulatedMs)
        assertEquals(1_765_799_400_000, t.runningSinceMs)
        assertEquals("22222222-2222-4222-8222-222222222222", t.quickActivityId)
        assertEquals("watch-start-0001", t.clientRef)
        val qa = s.quickActivities.single()
        assertEquals("target", qa.icon)
        assertEquals("Deep Work", qa.name)
        val g = s.goalsSummary.single()
        assertEquals("Meta diaria", g.name)
        assertEquals(5_400_000L, g.actualMs)
        assertEquals(21_600_000L, g.targetMs)
        assertEquals("on_track", g.pacing)
        assertEquals(listOf("action-id-1"), s.ackedActionIds)
        assertFalse(s.stale)
        assertEquals(0, s.pendingPhoneActions)
    }

    @Test
    fun canonical_snapshot_maps_to_drift_free_models() {
        val s = parseSnapshotEnvelope(CANONICAL_SNAPSHOT)!!
        val localNow = s.serverTimeMs + 3_000 // watch clock 3 s ahead of the server
        val merged = Reconciler.apply(WearState(serverUrl = "http://x"), s, localNow, SyncChannel.PHONE)
        val t = merged.activeTimers.single()
        assertEquals(TimerState.RUNNING, t.state)
        assertEquals("#943B20", t.colorHex)
        assertEquals(1_200_000L, t.currentElapsedMs(localNow)) // exact at the snapshot instant
        assertEquals(1_260_000L, t.currentElapsedMs(localNow + 60_000))
        // `icon` is carried verbatim ("target" is a legacy Material name: the UI falls back to the color dot).
        assertEquals(listOf(WearQuickActivity("22222222-2222-4222-8222-222222222222", "Deep Work", "#943B20", icon = "target")), merged.quickActivities)
        val g = merged.goals.single()
        assertEquals(GoalPeriod.DAY, g.period)
        assertEquals(false, g.periodKnown) // canonical goals_summary has no period: no "Today" label
        assertEquals(Pacing.ON_TRACK, g.pacing)
        assertEquals(5_400_000L, g.elapsedMs)
        assertEquals(21_600_000L, merged.dailyGoalMs)
        assertNull(merged.lastSyncError)
    }

    @Test
    fun minimal_snapshot_tolerates_omitted_optional_fields() {
        val s = parseSnapshotEnvelope(MINIMAL_SNAPSHOT)!!
        assertTrue(s.ackedActionIds.isEmpty())
        assertFalse(s.stale)
        assertEquals(0, s.pendingPhoneActions)
        assertNull(s.dailyGoalTargetMs)
        val t = s.activeTimers.single()
        assertNull(t.clientRef)
        assertFalse(t.isRunning)
        val m = Reconciler.apply(WearState(serverUrl = "http://x"), s, 5_000, SyncChannel.DIRECT).activeTimers.single()
        assertEquals(90_000L, m.currentElapsedMs(1_000_000))
    }

    @Test
    fun server_compact_timer_shape_is_tolerated() {
        val raw = """{"server_time_ms":1000000,"today_total_ms":0,"active_timers":[
            |{"id":"e-1","title":"Reading","color":"#FFAF91","state":"running","accumulated_ms":5000,"running_since_ms":990000}],
            |"quick_activities":[]}""".trimMargin()
        val s = parseSnapshotEnvelope(raw)!!
        val t = Reconciler.apply(WearState(serverUrl = "http://x"), s, 1_000_000, SyncChannel.DIRECT).activeTimers.single()
        assertEquals("e-1", t.id)
        assertEquals("Reading", t.title)
        assertEquals(15_000L, t.currentElapsedMs(1_000_000))
    }

    @Test
    fun legacy_bridge_keys_are_still_read() {
        val s = parseSnapshotEnvelope("""{"server_time_ms":1,"phone_pending_actions":3,"goals_summary":[{"id":"g","name":"G","period":"weekly","progress_ms":7,"target_ms":9}]}""")!!
        assertEquals(3, s.pendingPhoneActions)
        assertEquals(7L, s.goalsSummary.single().actualMs)
    }

    @Test
    fun canonical_action_round_trips_through_the_watch_model() {
        val a = WireJson.decodeFromString(ActionRequestDto.serializer(), CANONICAL_ACTION)
        assertEquals("start", a.action)
        assertEquals(1_500L, a.focusTargetSecs)
        assertNull(a.validationError())
        val pending = PendingWearAction(
            clientActionId = "watch-start-0001", type = WearActionType.START, timerId = "local-watch-start-0001",
            quickActivityId = "22222222-2222-4222-8222-222222222222", focusTargetMs = 1_500_000, clientTsMs = 1_765_800_000_000,
        )
        assertEquals(a, pending.toRequest())
        val json = WireJson.parseToJsonElement(pending.toRequest().encode().toString(Charsets.UTF_8)).jsonObject
        assertEquals(setOf("client_action_id", "action", "quick_activity_id", "focus_target_secs", "client_ts_ms"), json.keys)
        assertEquals(1_500L, json["focus_target_secs"]!!.jsonPrimitive.long)
    }

    @Test
    fun offline_entry_is_addressed_by_entry_client_ref() {
        val expected = WireJson.decodeFromString(ActionRequestDto.serializer(), OFFLINE_PAUSE_ACTION)
        val pending = PendingWearAction("watch-pause-0002", WearActionType.PAUSE, timerId = "local-watch-start-0001", clientTsMs = 1_765_800_060_000)
        assertEquals(expected, pending.toRequest())
        assertNull(expected.validationError())
        val json = WireJson.parseToJsonElement(pending.toRequest().encode().toString(Charsets.UTF_8)).jsonObject
        assertFalse(json.containsKey("entry_id"))
    }

    @Test
    fun actions_the_phone_would_reject_are_flagged() {
        val ok = ActionRequestDto("valid-id-0001", "pause", entryId = "e", clientTsMs = 1)
        assertNull(ok.validationError())
        assertNotNull(ok.copy(clientActionId = "short").validationError())
        assertNotNull(ok.copy(entryId = null).validationError())
        assertNotNull(ok.copy(action = "adjust", adjustDeltaSecs = 0).validationError())
        assertNotNull(ok.copy(focusTargetSecs = 60).validationError())
        assertNotNull(ok.copy(action = "explode").validationError())
    }

    @Test
    fun stale_phone_ack_keeps_optimistic_state_until_the_phone_queue_drains() {
        val start = PendingWearAction("watch-start-0009", WearActionType.START, timerId = "local-watch-start-0009", quickActivityId = "qa", clientTsMs = 1_000, sentAtMs = 1_100)
        val state = WearState(
            serverUrl = "http://x",
            quickActivities = listOf(WearQuickActivity("qa", "Lectura", "#FFAF91")),
            activeTimers = listOf(WearTimer("local-watch-start-0009", "Lectura", "#FFAF91", TimerState.RUNNING, 0, 1_000, quickActivityId = "qa", clientRef = "watch-start-0009")),
            pendingActions = listOf(start),
        )
        // Phone is offline: it queued the START and acks it on its cached (stale) snapshot.
        val stale = parseSnapshotEnvelope("""{"server_time_ms":900,"active_timers":[],"acked_action_ids":["watch-start-0009"],"stale":true,"pending_phone_actions":1}""")!!
        val s1 = Reconciler.apply(state, stale, 2_000, SyncChannel.PHONE)
        assertEquals(1, s1.activeTimers.size) // no flicker back to the cached state
        assertTrue(s1.pendingActions.single().phoneAcked)
        assertEquals(SyncEngine.ERR_OFFLINE, s1.lastSyncError)

        // Phone back online: server created the entry; phone queue drained.
        val fresh = parseSnapshotEnvelope("""{"server_time_ms":3000,"active_timers":[{"entry_id":"srv-1","name":"Lectura","state":"running","elapsed_ms":2000,"quick_activity_id":"qa","client_ref":"watch-start-0009"}],"acked_action_ids":[],"stale":false,"pending_phone_actions":0}""")!!
        val s2 = Reconciler.apply(s1, fresh, 3_000, SyncChannel.PHONE)
        assertTrue(s2.pendingActions.isEmpty())
        assertEquals(listOf("srv-1"), s2.activeTimers.map { it.id })
        assertNull(s2.lastSyncError)
    }

    @Test
    fun pair_config_from_the_phone_is_validated() {
        val raw = """{"v":1,"server_url":"http://192.168.1.10:4311","kind":"pairing_code","credential":"123456","issued_at_ms":1000,"expires_at_ms":301000}"""
        val cfg = PairConfigDto.decode(raw.toByteArray())!!
        assertTrue(cfg.isPairingCode)
        assertTrue(cfg.isUsable(2_000))
        assertFalse(cfg.isUsable(301_000))
        assertFalse(cfg.toString().contains("123456"))
        assertFalse(cfg.copy(credential = "12345").isUsable(2_000))
        assertNull(PairConfigDto.decode("nope".toByteArray()))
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
