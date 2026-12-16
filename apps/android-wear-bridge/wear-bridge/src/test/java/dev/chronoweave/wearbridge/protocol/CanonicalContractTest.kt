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

    // ------------------------------------------------------------------------------------------
    // W1 flagship extensions (docs/WEAR_OS_FLAGSHIP_SPEC.md §4). Same fixtures as tracker-server
    // (`crates/tracker-core/src/{api,wear}.rs` tests) and apps/wear-os.
    // ------------------------------------------------------------------------------------------

    @Test
    fun flagship_snapshot_reads_and_rewrites_every_new_field() {
        val s = WearSnapshot.decode(FLAGSHIP_SNAPSHOT)
        assertEquals(3, s.wearCaps)
        val (diseno, libre) = s.activeTimers
        assertEquals("11111111-1111-4111-8111-111111111111", diseno.projectId)
        assertEquals(listOf("22222222-2222-4222-8222-222222222222"), diseno.tagIds)
        assertEquals(7L, diseno.revision)
        // Free timer: revision + empty list present, project omitted.
        assertNull(libre.projectId)
        assertEquals(emptyList<String>(), libre.tagIds)
        assertEquals(2L, libre.revision)
        val (g1, g2) = s.goalsSummary
        assertEquals(GoalScopeRef("project", "11111111-1111-4111-8111-111111111111"), g1.scope)
        assertEquals(1_797_480_000_000, g1.untilMs)
        assertEquals(GoalScopeRef("all"), g2.scope)
        val h = s.hilo!!
        assertEquals(1_797_393_600_000, h.d)
        assertEquals("America/Santo_Domingo", h.z)
        assertEquals(1440, h.n)
        assertEquals(listOf(HiloColor("FFAF91", "Diseño"), HiloColor("A5D3B7", "Lectura")), h.p)
        assertEquals(listOf(HiloBlock(540, 80, 0), HiloBlock(600, 30, 1)), h.b)
        assertEquals(listOf(HiloMark(585, 0)), h.m)
        assertFalse(h.cut)
        assertEquals(listOf("a3"), s.rejectedActionIds)

        // Nothing is stripped on the way back out.
        val bytes = s.encodeBounded()
        assertTrue(bytes.size < WearSyncProtocol.MAX_SNAPSHOT_BYTES)
        assertEquals(s, WearSnapshot.decode(bytes))
        val json = JSONObject(String(bytes, Charsets.UTF_8))
        assertEquals(3, json.getInt("wear_caps"))
        assertEquals("a3", json.getJSONArray("rejected_action_ids").getString(0))
        val t0 = json.getJSONArray("active_timers").getJSONObject(0)
        for (key in listOf("project_id", "tag_ids", "revision")) assertTrue(key, t0.has(key))
        val t1 = json.getJSONArray("active_timers").getJSONObject(1)
        assertFalse(t1.has("project_id"))
        assertEquals(0, t1.getJSONArray("tag_ids").length())
        val goal = json.getJSONArray("goals_summary").getJSONObject(0)
        assertEquals("project", goal.getJSONObject("scope").getString("type"))
        assertEquals(1_797_480_000_000, goal.getLong("until_ms"))
        assertFalse(json.getJSONArray("goals_summary").getJSONObject(1).getJSONObject("scope").has("id"))
        val hilo = json.getJSONObject("hilo")
        assertEquals("[[540,80,0],[600,30,1]]", hilo.getJSONArray("b").toString())
        assertEquals("[[585,0]]", hilo.getJSONArray("m").toString())
        assertEquals("[[\"FFAF91\",\"Diseño\"],[\"A5D3B7\",\"Lectura\"]]", hilo.getJSONArray("p").toString())
        assertEquals(0, hilo.getInt("cut"))
    }

    @Test
    fun spec_hilo_example_matches_byte_budget_of_spec() {
        // «El ejemplo minificado mide 163 B» (key order as the server writes it).
        assertEquals(163, SPEC_HILO.toByteArray(Charsets.UTF_8).size)
        val h = DayThread.fromJson(JSONObject(SPEC_HILO).getJSONObject("hilo"))!!
        assertEquals(listOf(HiloMark(585, 0)), h.m)
        // org.json escapes '/', so the bridge always measures its own bytes.
        assertTrue(h.wireBytes() in 150..WearSyncProtocol.HILO_BUDGET_BYTES)
    }

    @Test
    fun legacy_snapshot_stays_legacy_after_a_round_trip() {
        val s = WearSnapshot.decode(CANONICAL_SNAPSHOT)
        assertNull(s.wearCaps)
        assertNull(s.hilo)
        assertTrue(s.rejectedActionIds.isEmpty())
        val t = s.activeTimers.single()
        assertNull(t.tagIds)
        assertNull(t.revision)
        assertNull(s.goalsSummary.single().scope)
        val json = JSONObject(String(s.encodeBounded(), Charsets.UTF_8))
        for (key in listOf("wear_caps", "hilo", "rejected_action_ids")) assertFalse(key, json.has(key))
        val timer = json.getJSONArray("active_timers").getJSONObject(0)
        for (key in listOf("project_id", "tag_ids", "revision")) assertFalse(key, timer.has(key))
    }

    @Test
    fun malformed_hilo_or_scope_degrade_to_absent_without_breaking_the_snapshot() {
        val dangling = FLAGSHIP_SNAPSHOT.replace("\"m\":[[585,0]]", "\"m\":[[585,9]]")
        val s = WearSnapshot.decode(dangling)
        assertNull(s.hilo)
        assertEquals(2, s.activeTimers.size)
        val badScope = FLAGSHIP_SNAPSHOT.replace("{\"type\":\"all\"}", "{\"type\":\"weird\"}")
        assertNull(WearSnapshot.decode(badScope).goalsSummary[1].scope)
        val noId = FLAGSHIP_SNAPSHOT.replace(
            "{\"type\":\"project\",\"id\":\"11111111-1111-4111-8111-111111111111\"}",
            "{\"type\":\"project\"}",
        )
        assertNull(WearSnapshot.decode(noId).goalsSummary[0].scope)
    }

    @Test
    fun spec_edit_actions_parse_validate_and_round_trip_under_1024_bytes() {
        val expected = listOf(WearActionType.ASSIGN, WearActionType.ASSIGN, WearActionType.TITLE, WearActionType.NOTE)
        for ((body, type) in SPEC_EDIT_ACTIONS.zip(expected)) {
            assertTrue(body.toByteArray(Charsets.UTF_8).size < WearSyncProtocol.MAX_ACTION_BYTES)
            val a = WearAction.decode(body.toByteArray())
            assertEquals(type, a.action)
            assertEquals("s1", a.entryClientRef)
            assertEquals(a, WearAction.decode(a.encode()))
            // Every key the watch sent is forwarded untouched.
            val sent = JSONObject(body)
            val out = JSONObject(String(a.encode(), Charsets.UTF_8))
            for (key in sent.keys()) assertEquals(key, sent.get(key).toString(), out.get(key).toString())
            assertEquals(sent.length(), out.length())
        }
        val (proj, tag, title, note) = SPEC_EDIT_ACTIONS.map { WearAction.decode(it.toByteArray()) }
        assertEquals("11111111-1111-4111-8111-111111111111", proj.projectId)
        assertEquals("22222222-2222-4222-8222-222222222222", tag.addTagId)
        assertEquals("Revisión de planos", title.text)
        assertEquals("Falta la medida del patio.", note.text)
    }

    @Test
    fun edit_action_rules_match_the_server() {
        val base = WearAction("a1", WearActionType.ASSIGN, clientTsMs = 1, entryClientRef = "s1", projectId = "p")
        base.validate()
        fun rejects(a: WearAction) = try {
            a.validate(); throw AssertionError("expected rejection: $a")
        } catch (expected: WearProtocolException) {
        }
        rejects(base.copy(addTagId = "t"))
        rejects(base.copy(projectId = null))
        rejects(base.copy(projectId = null, clearProject = false))
        rejects(base.copy(entryId = "e"))
        rejects(base.copy(entryClientRef = null, entryId = "e")) // remote project change needs if_revision
        base.copy(entryClientRef = null, entryId = "e", ifRevision = 4).validate()
        base.copy(projectId = null, clearProject = true).validate()
        base.copy(projectId = null, removeTagId = "t", entryClientRef = null, entryId = "e").validate()
        rejects(base.copy(ifRevision = -1))
        rejects(base.copy(text = "x"))
        rejects(base.copy(tagId = "t"))
        val title = WearAction("a3", WearActionType.TITLE, clientTsMs = 1, entryClientRef = "s1", text = "ñ".repeat(80))
        title.validate()
        rejects(title.copy(text = "ñ".repeat(81)))
        rejects(title.copy(text = "  "))
        rejects(title.copy(text = "a\nb"))
        rejects(title.copy(entryClientRef = null, entryId = "e"))
        title.copy(entryClientRef = null, entryId = "e", ifRevision = 0).validate()
        val note = WearAction("a4", WearActionType.NOTE, clientTsMs = 1, entryId = "e", text = "🙂".repeat(240))
        note.validate() // 240 code points (480 UTF-16 units)
        rejects(note.copy(text = "🙂".repeat(241)))
        rejects(WearAction("p1", WearActionType.PAUSE, clientTsMs = 1, entryId = "e", ifRevision = 1))
        rejects(WearAction("p1", WearActionType.PAUSE, clientTsMs = 1, entryId = "e", text = "x"))
        rejects(WearAction("p1", WearActionType.START, clientTsMs = 1, addTagId = "t"))
        // Byte limits apply on top of characters, measured on the real encoding: org.json writes '€' as \u20ac
        // (6 bytes), so 240 of them pass validation but exceed the 1024 B Data Layer limit — never truncated.
        val huge = WearAction("a5", WearActionType.NOTE, clientTsMs = 1, entryClientRef = "s1", text = "€".repeat(240), offline = true)
        huge.validate()
        try {
            huge.encode(); throw AssertionError("expected the 1024 B limit")
        } catch (expected: WearProtocolException) {
        }
        val fits = huge.copy(text = "ñ".repeat(240))
        assertTrue(fits.encode().size < WearSyncProtocol.MAX_ACTION_BYTES)
    }

    @Test
    fun quick_start_forwards_project_and_tag_together_and_offline_flag_survives() {
        val a = WearAction(
            "qs-1", WearActionType.START, clientTsMs = 1_797_426_000_000,
            projectId = "11111111-1111-4111-8111-111111111111", tagId = "22222222-2222-4222-8222-222222222222",
            offline = true,
        )
        val json = JSONObject(String(a.encode(), Charsets.UTF_8))
        assertEquals("11111111-1111-4111-8111-111111111111", json.getString("project_id"))
        assertEquals("22222222-2222-4222-8222-222222222222", json.getString("tag_id"))
        assertTrue(json.getBoolean("offline"))
        assertEquals(a, WearAction.decode(a.encode()))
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

        /** The spec's «El Hilo en bytes» example, minified exactly as tracker-server writes it. */
        const val SPEC_HILO =
            """{"hilo":{"d":1797393600000,"z":"America/Santo_Domingo","n":1440,"p":[["FFAF91","Diseño"],["A5D3B7","Lectura"]],"b":[[540,80,0],[600,30,1]],"m":[[585,0]],"cut":0}}"""

        /** The four independent bodies of the spec («Acciones»), byte-for-byte. */
        val SPEC_EDIT_ACTIONS = listOf(
            """{"action":"assign","client_action_id":"a1","client_ts_ms":1797426000000,"entry_client_ref":"s1","project_id":"11111111-1111-4111-8111-111111111111"}""",
            """{"action":"assign","client_action_id":"a2","client_ts_ms":1797426010000,"entry_client_ref":"s1","add_tag_id":"22222222-2222-4222-8222-222222222222"}""",
            """{"action":"title","client_action_id":"a3","client_ts_ms":1797426020000,"entry_client_ref":"s1","text":"Revisión de planos"}""",
            """{"action":"note","client_action_id":"a4","client_ts_ms":1797426030000,"entry_client_ref":"s1","text":"Falta la medida del patio."}""",
        )

        /** Flagship server snapshot (16 Dec 2026, Santo Domingo) with every additive field. */
        const val FLAGSHIP_SNAPSHOT = """{
  "v": 1,
  "server_time_ms": 1797429000000,
  "today_total_ms": 6600000,
  "daily_goal_target_ms": 21600000,
  "wear_caps": 3,
  "active_timers": [
    {
      "entry_id": "33333333-3333-4333-8333-333333333333",
      "name": "Diseño",
      "color": "#FFAF91",
      "state": "running",
      "elapsed_ms": 4800000,
      "client_ref": "s1",
      "project_id": "11111111-1111-4111-8111-111111111111",
      "tag_ids": ["22222222-2222-4222-8222-222222222222"],
      "revision": 7
    },
    {
      "entry_id": "44444444-4444-4444-8444-444444444444",
      "name": "",
      "color": "#943B20",
      "state": "paused",
      "elapsed_ms": 60000,
      "tag_ids": [],
      "revision": 2
    }
  ],
  "quick_activities": [],
  "goals_summary": [
    { "id": "55555555-5555-4555-8555-555555555555", "name": "Diseño diario", "actual_ms": 4800000, "target_ms": 7200000, "pacing": "on_track", "period": "day", "scope": {"type":"project","id":"11111111-1111-4111-8111-111111111111"}, "until_ms": 1797480000000 },
    { "id": "66666666-6666-4666-8666-666666666666", "name": "Total", "actual_ms": 6600000, "target_ms": 21600000, "pacing": "behind", "period": "day", "scope": {"type":"all"}, "until_ms": 1797480000000 }
  ],
  "acked_action_ids": ["a1", "a2"],
  "rejected_action_ids": ["a3"],
  "hilo": {"d":1797393600000,"z":"America/Santo_Domingo","n":1440,"p":[["FFAF91","Diseño"],["A5D3B7","Lectura"]],"b":[[540,80,0],[600,30,1]],"m":[[585,0]],"cut":0}
}"""

        const val OFFLINE_PAUSE_ACTION = """{
  "client_action_id": "watch-pause-0002",
  "action": "pause",
  "entry_client_ref": "watch-start-0001",
  "client_ts_ms": 1765800060000
}"""
    }
}
