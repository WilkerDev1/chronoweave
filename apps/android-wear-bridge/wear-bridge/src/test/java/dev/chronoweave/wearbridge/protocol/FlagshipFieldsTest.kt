package dev.chronoweave.wearbridge.protocol

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Optional, backward-compatible snapshot fields: timer `icon`, `accent_dark_hex` and the `pomodoro` summary. */
class FlagshipFieldsTest {

    private val legacy = """{"server_time_ms":1765800000000,"today_total_ms":0,"active_timers":[{"entry_id":"e1","name":"Leer","state":"running","elapsed_ms":60000}],"quick_activities":[{"id":"q1","name":"Leer"}],"goals_summary":[]}"""

    private val flagship = """{"v":1,"server_time_ms":1765800000000,"today_total_ms":0,
        "active_timers":[{"entry_id":"e1","name":"Leer","color":"#943B20","state":"running","elapsed_ms":60000,"icon":"📚"}],
        "quick_activities":[{"id":"q1","name":"Leer","icon":"📚"}],"goals_summary":[],
        "accent_dark_hex":"#a5d3b7",
        "pomodoro":{"phase":"focus","cycle_index":2,"cycles_per_long_break":4,"focus_seconds":1500,"short_seconds":300,"long_seconds":1200,"entry_id":"e1","block_id":"blk-1","due_at_ms":1765801440000,"remaining_seconds":1440}}"""

    @Test
    fun legacy_snapshot_has_no_new_fields_and_encodes_without_them() {
        val s = WearSnapshot.decode(legacy)
        assertNull(s.activeTimers.single().icon)
        assertNull(s.accentDarkHex)
        assertNull(s.pomodoro)
        val json = JSONObject(String(s.encodeBounded(), Charsets.UTF_8))
        assertFalse(json.has("accent_dark_hex"))
        assertFalse(json.has("pomodoro"))
        assertFalse(json.getJSONArray("active_timers").getJSONObject(0).has("icon"))
    }

    @Test
    fun flagship_fields_round_trip() {
        val s = WearSnapshot.decode(flagship)
        assertEquals("📚", s.activeTimers.single().icon)
        assertEquals("📚", s.quickActivities.single().icon)
        assertEquals("#A5D3B7", s.accentDarkHex) // normalised
        val p = s.pomodoro!!
        assertEquals("focus", p.phase)
        assertEquals(2, p.cycleIndex)
        assertEquals(4, p.cyclesPerLongBreak)
        assertEquals(1500L, p.focusSeconds)
        assertEquals("e1", p.entryId)
        assertEquals(1_765_801_440_000, p.dueAtMs)
        assertEquals(1440L, p.remainingSeconds)
        assertFalse(p.paused)
        assertEquals(s, WearSnapshot.decode(s.encodeBounded()))
    }

    @Test
    fun invalid_accent_is_dropped() {
        for (bad in listOf("red", "#FFF", "#GG0000", "#FFAF9100", "")) {
            val s = WearSnapshot.decode(legacy.replace("\"goals_summary\":[]", "\"goals_summary\":[],\"accent_dark_hex\":\"$bad\""))
            assertNull(bad, s.accentDarkHex)
        }
    }

    @Test
    fun unknown_pomodoro_phase_or_bad_durations_are_ignored_not_fatal() {
        val badPhase = legacy.replace("\"goals_summary\":[]", "\"goals_summary\":[],\"pomodoro\":{\"phase\":\"nap\",\"focus_seconds\":1500}")
        assertNull(WearSnapshot.decode(badPhase).pomodoro)
        val badFocus = legacy.replace("\"goals_summary\":[]", "\"goals_summary\":[],\"pomodoro\":{\"phase\":\"focus\",\"focus_seconds\":0}")
        assertNull(WearSnapshot.decode(badFocus).pomodoro)
    }

    @Test
    fun server_session_response_parses_rfc3339_due_at() {
        val body = """{"session":{"id":"s","block_id":"b-1","cycle_index":1,"cycles_per_long_break":4,"phase":"short_break",
            "entry_id":null,"focus_seconds":1500,"short_seconds":300,"long_seconds":1200,
            "due_at":"2025-12-15T12:05:00.250Z","paused":false,"remaining_seconds":300,"version":3,"updated_at":"2025-12-15T12:00:00Z"}}"""
        val p = PomodoroSummary.fromSessionResponse(body)!!
        assertEquals("short_break", p.phase)
        assertNull(p.entryId)
        assertEquals(1_765_800_300_250, p.dueAtMs)
        assertNull(PomodoroSummary.fromSessionResponse("""{"session":null}"""))
        assertNull(PomodoroSummary.fromSessionResponse("not json"))
    }

    @Test
    fun rfc3339_parser_handles_offsets_and_rejects_garbage() {
        assertEquals(0L, parseRfc3339Ms("1970-01-01T00:00:00Z"))
        assertEquals(1_765_800_000_000, parseRfc3339Ms("2025-12-15T12:00:00Z"))
        assertEquals(1_765_800_000_000, parseRfc3339Ms("2025-12-15T13:00:00+01:00"))
        assertEquals(1_765_800_000_123, parseRfc3339Ms("2025-12-15T12:00:00.123456789Z"))
        assertEquals(951_782_400_000, parseRfc3339Ms("2000-02-29T00:00:00Z"))
        assertNull(parseRfc3339Ms("2025-13-01T00:00:00Z"))
        assertNull(parseRfc3339Ms("yesterday"))
    }

    @Test
    fun icons_are_trimmed_before_any_timer_and_pomodoro_before_timers() {
        val many = WearSnapshot.decode(flagship).let { s ->
            s.copy(
                activeTimers = (1..14).map { i -> s.activeTimers.single().copy(entryId = "entry-$i-" + "x".repeat(20), name = "Actividad número $i con nombre largo") },
                quickActivities = (1..30).map { i -> QuickActivitySummary("q-$i-" + "y".repeat(30), "Favorito $i con nombre", "#123456", "🎯") },
            )
        }
        val bytes = many.encodeBounded()
        assertTrue(bytes.size < WearSyncProtocol.MAX_SNAPSHOT_BYTES)
        val out = WearSnapshot.decode(bytes)
        assertTrue(out.truncated)
        assertTrue(out.activeTimers.all { it.icon == null })
        assertNotNull("pomodoro survives while timers still fit", out.pomodoro)
        assertEquals("#A5D3B7", out.accentDarkHex)
    }

    @Test
    fun quick_start_projects_and_tags_round_trip_and_are_optional() {
        val legacyJson = JSONObject(String(WearSnapshot.decode(legacy).encodeBounded(), Charsets.UTF_8))
        assertFalse(legacyJson.has("projects"))
        assertFalse(legacyJson.has("tags"))
        val withCatalog = legacy.replace(
            "\"goals_summary\":[]",
            "\"goals_summary\":[],\"projects\":[{\"id\":\"p1\",\"name\":\"Tesis\",\"color\":\"#165879\",\"icon\":\"🎓\"}]," +
                "\"tags\":[{\"id\":\"t1\",\"name\":\"foco\",\"color\":\"#943B20\"}]",
        )
        val s = WearSnapshot.decode(withCatalog)
        assertEquals(listOf(ProjectSummary("p1", "Tesis", "#165879", "🎓")), s.projects)
        assertEquals(listOf(TagSummary("t1", "foco", "#943B20", null)), s.tags)
        assertEquals(s, WearSnapshot.decode(s.encodeBounded()))
    }

    @Test
    fun oversized_snapshot_drops_tags_then_projects_before_favorites() {
        val projects = (1..12).map { ProjectSummary("project-id-$it-0000-0000-0000", "Proyecto número $it", "#165879", "🎓") }
        val tags = (1..12).map { TagSummary("tag-id-$it-0000-0000-0000-000000", "etiqueta-$it", "#943B20", "🏷️") }
        val small = WearSnapshot(serverTimeMs = 1, todayTotalMs = 0, projects = projects, tags = tags)
        // Whenever it fits, nothing is dropped.
        assertEquals(small, WearSnapshot.decode(small.encodeBounded()))
        val qa = (1..8).map { QuickActivitySummary("qa-id-$it-0000-0000-0000-0000000", "Actividad $it", "#315F4B") }
        val huge = small.copy(quickActivities = qa, projects = projects + projects.map { it.copy(id = it.id + "x") } + projects.map { it.copy(id = it.id + "y") })
        val bytes = huge.encodeBounded()
        assertTrue(bytes.size < WearSyncProtocol.MAX_SNAPSHOT_BYTES)
        val out = WearSnapshot.decode(bytes)
        assertTrue(out.truncated)
        assertTrue(out.tags.isEmpty())
        assertTrue(out.projects.size < huge.projects.size)
        assertEquals(qa.size, out.quickActivities.size) // favorites kept
    }
}
