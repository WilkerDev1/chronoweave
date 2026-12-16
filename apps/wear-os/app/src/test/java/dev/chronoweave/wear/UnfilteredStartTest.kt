package dev.chronoweave.wear

import dev.chronoweave.wear.data.ChronoStore
import dev.chronoweave.wear.data.FREE_TIMER_COLOR_HEX
import dev.chronoweave.wear.data.InMemoryStateStore
import dev.chronoweave.wear.data.PendingWearAction
import dev.chronoweave.wear.data.PomodoroEngine
import dev.chronoweave.wear.data.SyncChannel
import dev.chronoweave.wear.data.TimerEngine
import dev.chronoweave.wear.data.TimerIntent
import dev.chronoweave.wear.data.TimerRepository
import dev.chronoweave.wear.data.TimerState
import dev.chronoweave.wear.data.WearActionType
import dev.chronoweave.wear.data.WearProject
import dev.chronoweave.wear.data.WearQuickActivity
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.data.WearTag
import dev.chronoweave.wear.data.WearTimer
import dev.chronoweave.wear.sync.ActionRequestDto
import dev.chronoweave.wear.sync.DirectSyncClient
import dev.chronoweave.wear.sync.PomodoroApi
import dev.chronoweave.wear.sync.PomodoroController
import dev.chronoweave.wear.sync.Reconciler
import dev.chronoweave.wear.sync.WearProtocol
import dev.chronoweave.wear.sync.WireJson
import dev.chronoweave.wear.sync.parseSnapshotEnvelope
import dev.chronoweave.wear.sync.toRequest
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/** Unfiltered Quick Start, «Por proyecto» / «Por etiqueta» starts, and the unfiltered Pomodoro block. */
class UnfilteredStartTest {

    private val min = 60_000L
    private val now = 1_765_800_000_000L

    private val project = WearProject("p1", "Tesis", "#165879", "💻")
    private val tag = WearTag("g1", "deep", "#A5D3B7", "🏷️")
    private val fav = WearQuickActivity("q1", "Lectura", "#165879", "📚")

    private fun running(id: String, title: String = "Otro") = WearTimer(
        id = id, title = title, colorHex = "#943B20", state = TimerState.RUNNING,
        accumulatedMs = 0L, runningSinceEpochMs = now - 5 * min,
    )

    private fun snapshot(extra: String = "", timers: String = "[]", stale: Boolean = false) =
        parseSnapshotEnvelope(
            """{"v":1,"server_time_ms":$now,"today_total_ms":0,"active_timers":$timers,
               "quick_activities":[],"goals_summary":[],"stale":$stale$extra}""",
        )!!

    // ------------------------------------------------------------------------- snapshot: projects & tags ----

    @Test
    fun snapshot_parses_projects_and_tags() {
        val s = snapshot(
            ""","projects":[{"id":"p1","name":"Tesis","color":"#165879","icon":"💻"},{"id":"p2","title":"Casa"}],
               "tags":[{"id":"g1","name":"deep","color_hex":"#A5D3B7","icon":"🏷️"},{"id":"g2","name":"call"}]""",
        )
        assertEquals(2, s.projects!!.size)
        assertEquals("Tesis", s.projects!![0].name)
        assertEquals("💻", s.projects!![0].icon)
        assertEquals("Casa", s.projects!![1].name) // legacy `title` key
        assertEquals("#A5D3B7", s.tags!![0].color) // `color_hex` alias
        val st = Reconciler.apply(WearState(serverUrl = "https://s"), s, now, SyncChannel.DIRECT)
        assertEquals(listOf(project, WearProject("p2", "Casa", FREE_TIMER_COLOR_HEX)), st.projects)
        assertEquals(tag, st.tags[0])
        assertEquals(WearTag("g2", "call", FREE_TIMER_COLOR_HEX), st.tags[1])
    }

    @Test
    fun older_snapshot_without_projects_or_tags_keeps_the_watch_copy() {
        val s = snapshot()
        assertNull("omitted = older server", s.projects)
        assertNull(s.tags)
        val before = WearState(serverUrl = "https://s", projects = listOf(project), tags = listOf(tag))
        val after = Reconciler.apply(before, s, now, SyncChannel.PHONE)
        assertEquals(listOf(project), after.projects)
        assertEquals(listOf(tag), after.tags)
    }

    @Test
    fun empty_lists_clear_only_on_a_fresh_complete_snapshot() {
        val before = WearState(serverUrl = "https://s", projects = listOf(project), tags = listOf(tag))
        // Stale but not blank (the phone's cached copy holds a clock): the empty catalogs still must not wipe ours.
        val stale = snapshot(
            ""","projects":[],"tags":[]""",
            timers = """[{"entry_id":"e1","name":"Lectura","state":"running","elapsed_ms":1000}]""",
            stale = true,
        )
        assertFalse(Reconciler.isBlankStale(stale))
        val keptStale = Reconciler.apply(before, stale, now, SyncChannel.PHONE)
        assertEquals(listOf(project), keptStale.projects)
        assertEquals(listOf(tag), keptStale.tags)

        val truncated = snapshot(""","projects":[],"tags":[],"truncated":true""")
        assertEquals(listOf(project), Reconciler.apply(before, truncated, now, SyncChannel.PHONE).projects)

        val fresh = snapshot(""","projects":[],"tags":[]""")
        val cleared = Reconciler.apply(before, fresh, now, SyncChannel.DIRECT)
        assertTrue(cleared.projects.isEmpty())
        assertTrue(cleared.tags.isEmpty())
    }

    @Test
    fun blank_stale_snapshot_never_wipes_projects_or_tags() {
        val before = WearState(serverUrl = "https://s", projects = listOf(project), tags = listOf(tag))
        val blank = snapshot(stale = true)
        assertTrue(Reconciler.isBlankStale(blank))
        val after = Reconciler.apply(before, blank, now, SyncChannel.PHONE)
        assertEquals(listOf(project), after.projects)
        assertEquals(listOf(tag), after.tags)
    }

    // ---------------------------------------------------------------------------- action wire format ----

    @Test
    fun unfiltered_start_serializes_without_any_target_and_is_valid() {
        val m = TimerEngine.apply(emptyList(), null, TimerIntent.StartFree("Tiempo libre"), now, "act-free-0001")
        val req = m.action!!.toRequest()
        assertNull(req.validationError())
        val json = WireJson.parseToJsonElement(req.encode().toString(Charsets.UTF_8)).jsonObject
        assertEquals("\"start\"", json["action"].toString())
        for (absent in listOf("quick_activity_id", "project_id", "tag_id", "entry_id", "entry_client_ref")) {
            assertFalse("$absent must be omitted", absent in json)
        }
    }

    @Test
    fun project_and_tag_starts_carry_their_ids() {
        val p = TimerEngine.apply(emptyList(), null, TimerIntent.StartProject(project), now, "act-proj-0001").action!!.toRequest()
        assertEquals("p1", p.projectId)
        assertNull(p.tagId)
        assertNull(p.quickActivityId)
        assertNull(p.validationError())
        assertTrue(p.encode().toString(Charsets.UTF_8).contains("\"project_id\":\"p1\""))

        val t = TimerEngine.apply(emptyList(), null, TimerIntent.StartTag(tag), now, "act-tag0-0001").action!!.toRequest()
        assertEquals("g1", t.tagId)
        assertNull(t.projectId)
        assertNull(t.validationError())
        assertTrue(t.encode().toString(Charsets.UTF_8).contains("\"tag_id\":\"g1\""))

        val decoded = WireJson.decodeFromString(ActionRequestDto.serializer(), """{"client_action_id":"act-tag0-0001","action":"start","tag_id":"g1","client_ts_ms":1}""")
        assertEquals("g1", decoded.tagId)
    }

    @Test
    fun project_or_tag_outside_start_or_blank_is_rejected() {
        val base = ActionRequestDto(clientActionId = "act-00000001", action = "pause", entryId = "e1", clientTsMs = now)
        assertNull(base.validationError())
        assertEquals("project_id", base.copy(projectId = "p1").validationError())
        assertEquals("tag_id", base.copy(tagId = "g1").validationError())
        val start = ActionRequestDto(clientActionId = "act-00000002", action = "start", clientTsMs = now)
        assertNull(start.validationError())
        assertEquals("project_id", start.copy(projectId = " ").validationError())
        assertEquals("quick_activity_id", start.copy(quickActivityId = "").validationError())
    }

    // ---------------------------------------------------------------------------- optimistic engine ----

    @Test
    fun free_start_creates_a_copper_untitled_clock_without_touching_others() {
        val other = running("srv-1")
        val m = TimerEngine.apply(listOf(other), "srv-1", TimerIntent.StartFree("Tiempo libre"), now, "act-free-0001")
        assertEquals(2, m.timers.size)
        assertEquals(other, m.timers[0]) // bit-for-bit
        val t = m.timers[1]
        assertEquals("local-act-free-0001", t.id)
        assertEquals("Tiempo libre", t.title)
        assertEquals("#FFAF91", t.colorHex)
        assertNull(t.icon)
        assertNull(t.quickActivityId)
        assertTrue(t.isRunning)
        assertEquals(0L, t.currentElapsedMs(now))
        assertEquals(t.id, m.selectedTimerId)
        val a = m.action!!
        assertEquals(WearActionType.START, a.type)
        assertNull(a.quickActivityId)
        assertNull(a.projectId)
        assertNull(a.tagId)
        assertEquals("Tiempo libre", a.title)

        // A second free start is a second clock (no favorite to dedupe on).
        val m2 = TimerEngine.apply(m.timers, m.selectedTimerId, TimerIntent.StartFree("Tiempo libre"), now + 1_000, "act-free-0002")
        assertEquals(3, m2.timers.size)
    }

    @Test
    fun project_start_uses_name_color_and_emoji() {
        val m = TimerEngine.apply(emptyList(), null, TimerIntent.StartProject(project, focusTargetMs = 25 * min), now, "act-proj-0001")
        val t = m.timers.single()
        assertEquals("Tesis", t.title)
        assertEquals("#165879", t.colorHex)
        assertEquals("💻", t.icon)
        assertEquals(25 * min, t.focusTargetMs)
        assertEquals("p1", m.action!!.projectId)
        assertEquals("💻", m.action!!.icon)
    }

    @Test
    fun tag_start_is_titled_hash_name_with_tag_color_and_emoji() {
        val m = TimerEngine.apply(emptyList(), null, TimerIntent.StartTag(tag), now, "act-tag0-0001")
        val t = m.timers.single()
        assertEquals("#deep", t.title)
        assertEquals("#A5D3B7", t.colorHex)
        assertEquals("🏷️", t.icon)
        assertEquals("g1", m.action!!.tagId)
    }

    @Test
    fun replaying_the_same_start_never_duplicates_the_clock() {
        val m = TimerEngine.apply(emptyList(), null, TimerIntent.StartFree("Tiempo libre"), now, "act-free-0001")
        val again = TimerEngine.apply(m.timers, null, TimerIntent.StartFree("Tiempo libre"), now, "act-free-0001")
        assertEquals(1, again.timers.size)
        assertNull(again.action)
        assertEquals(m.timers.single().id, again.selectedTimerId)
    }

    @Test
    fun quick_activity_start_is_unchanged() {
        val m = TimerEngine.apply(emptyList(), null, TimerIntent.Start(fav), now, "act-fav0-0001")
        assertEquals("q1", m.timers.single().quickActivityId)
        assertEquals("q1", m.action!!.quickActivityId)
        assertNull(m.action!!.projectId)
        val again = TimerEngine.apply(m.timers, null, TimerIntent.Start(fav), now + 1, "act-fav0-0002")
        assertEquals("an active favorite is focused, not duplicated", 1, again.timers.size)
    }

    @Test
    fun repository_starts_from_synced_catalogs() = runTest {
        var seq = 0
        val store = InMemoryStateStore(WearState(serverUrl = "https://s", projects = listOf(project), tags = listOf(tag)))
        val repo = TimerRepository(store, clock = { now }, newActionId = { "act-000${++seq}" })
        assertNotNull(repo.startFree("Free timer"))
        assertNotNull(repo.startProject("p1"))
        assertNotNull(repo.startTag("g1"))
        assertNull("unknown project", repo.startProject("gone"))
        assertNull("unknown tag", repo.startTag("gone"))
        val s = store.current()
        assertEquals(listOf("Free timer", "Tesis", "#deep"), s.activeTimers.map { it.title })
        assertEquals(3, s.pendingActions.size)
        assertEquals(listOf(null, "p1", null), s.pendingActions.map { it.projectId })
        assertEquals(listOf(null, null, "g1"), s.pendingActions.map { it.tagId })
    }

    // ------------------------------------------------------------------------------- reconciliation ----

    @Test
    fun pending_free_project_and_tag_starts_replay_over_a_snapshot() {
        val free = TimerEngine.apply(emptyList(), null, TimerIntent.StartFree("Tiempo libre"), now, "act-free-0001")
        val proj = TimerEngine.apply(free.timers, null, TimerIntent.StartProject(project), now, "act-proj-0001")
        val tg = TimerEngine.apply(proj.timers, null, TimerIntent.StartTag(tag), now, "act-tag0-0001")
        // The projects / tags vanished from the catalog meanwhile: the copied title, color and emoji still replay.
        val before = WearState(
            serverUrl = "https://s",
            activeTimers = tg.timers,
            pendingActions = listOf(free.action!!, proj.action!!, tg.action!!),
        )
        val after = Reconciler.apply(before, snapshot(""","projects":[],"tags":[]"""), now + 2_000, SyncChannel.DIRECT)
        assertEquals(listOf("Tiempo libre", "Tesis", "#deep"), after.activeTimers.map { it.title })
        assertEquals(listOf(null, "💻", "🏷️"), after.activeTimers.map { it.icon })
        assertEquals(3, after.pendingActions.size)
    }

    @Test
    fun acked_project_start_maps_to_the_server_entry_and_keeps_its_emoji() {
        val proj = TimerEngine.apply(emptyList(), null, TimerIntent.StartProject(project), now, "act-proj-0001")
        val before = WearState(serverUrl = "https://s", activeTimers = proj.timers, pendingActions = listOf(proj.action!!), projects = listOf(project))
        val snap = snapshot(
            ""","acked_action_ids":["act-proj-0001"]""",
            timers = """[{"entry_id":"srv-7","name":"Tesis","color":"#165879","state":"running","elapsed_ms":2000,"client_ref":"act-proj-0001"}]""",
        )
        val after = Reconciler.apply(before, snap, now + 2_000, SyncChannel.DIRECT)
        val t = after.activeTimers.single()
        assertEquals("srv-7", t.id)
        assertEquals("💻", t.icon)
        assertTrue(after.pendingActions.isEmpty())
    }

    // ---------------------------------------------------------------------------- persistence ----

    @Test
    fun store_json_round_trips_catalogs_and_new_action_fields() {
        val json = ChronoStore.StoreJson
        val projects = ListSerializer(WearProject.serializer())
        assertEquals(listOf(project), json.decodeFromString(projects, json.encodeToString(projects, listOf(project))))
        val tags = ListSerializer(WearTag.serializer())
        assertEquals(listOf(tag), json.decodeFromString(tags, json.encodeToString(tags, listOf(tag))))
        val a = PendingWearAction("act-00000001", WearActionType.START, projectId = "p1", tagId = null, clientTsMs = 1L, icon = "💻")
        assertEquals(a, json.decodeFromString(PendingWearAction.serializer(), json.encodeToString(PendingWearAction.serializer(), a)))
        // Actions queued by an older build (no project / tag keys) still decode.
        val old = json.decodeFromString(PendingWearAction.serializer(), """{"clientActionId":"act-00000002","type":"start","quickActivityId":"q1","clientTsMs":1}""")
        assertNull(old.projectId)
        assertNull(old.tagId)
        // Sign-out drops the account's catalogs.
        assertTrue(WearState(serverUrl = "https://s", projects = listOf(project), tags = listOf(tag)).signedOut().projects.isEmpty())
    }

    // ---------------------------------------------------------------------------- unfiltered Pomodoro ----

    private class RecordingApi(private val code: Int, private val body: String = """{"session":null}""") : PomodoroApi {
        val bodies = mutableListOf<String>()
        override fun getPomodoro(baseUrl: String, token: String) = DirectSyncClient.Result.Ok(200, body)
        override fun postPomodoro(baseUrl: String, token: String, path: String, body: String, idempotencyKey: String?): DirectSyncClient.Result {
            bodies += body
            return if (code in 200..299) DirectSyncClient.Result.Ok(code, this.body) else DirectSyncClient.Result.HttpError(code, "")
        }
    }

    private fun controller(store: InMemoryStateStore, api: PomodoroApi?): PomodoroController {
        var seq = 0
        val repo = TimerRepository(store, clock = { now }, newActionId = { "act-000${++seq}" })
        return PomodoroController(
            store = store, repo = repo, api = api, syncNow = {}, onSignal = {}, onStateChanged = {},
            clock = { now }, newBlockId = { "block-1" }, freeTimerTitle = { "Tiempo libre" },
        )
    }

    @Test
    fun unfiltered_pomodoro_starts_locally_without_any_favorite() = runTest {
        val store = InMemoryStateStore(WearState(serverUrl = "https://s")) // phone-only pairing, zero favorites
        val c = controller(store, RecordingApi(200))
        assertEquals(PomodoroController.StartResult.LOCAL, c.start(null, PomodoroEngine.PRESETS[0]))
        val s = store.current()
        val t = s.activeTimers.single()
        assertEquals("Tiempo libre", t.title)
        assertNull(t.quickActivityId)
        assertEquals(25 * min, t.focusTargetMs)
        val a = s.pendingActions.single()
        assertEquals(WearActionType.START, a.type)
        assertNull(a.quickActivityId)
        assertNull(a.toRequest().validationError())
        assertEquals(t.id, s.pomodoro!!.entryId)
        assertNull(s.pomodoro!!.activityId)
        assertTrue(s.pomodoro!!.local)
    }

    @Test
    fun unfiltered_pomodoro_on_the_server_omits_quick_activity_id() = runTest {
        val store = InMemoryStateStore(WearState(serverUrl = "https://s", accessToken = "tok"))
        val api = RecordingApi(
            200,
            """{"session":{"phase":"focus","block_id":"block-1","cycle_index":1,"cycles_per_long_break":4,"entry_id":"srv-9",
               "focus_seconds":1500,"short_seconds":300,"long_seconds":1200,"remaining_seconds":1500}}""",
        )
        val c = controller(store, api)
        assertEquals(PomodoroController.StartResult.SERVER, c.start(null, PomodoroEngine.PRESETS[0]))
        val body = WireJson.parseToJsonElement(api.bodies.single()).jsonObject
        assertFalse("unfiltered block: no quick_activity_id", "quick_activity_id" in body)
        assertEquals("1500", body["focus_seconds"].toString())
        assertEquals("srv-9", store.current().pomodoro!!.entryId)
        assertNull(store.current().pomodoro!!.activityId)
        assertTrue(store.current().pendingActions.isEmpty())
    }

    @Test
    fun unfiltered_pomodoro_falls_back_locally_on_an_older_server() = runTest {
        val store = InMemoryStateStore(WearState(serverUrl = "https://s", accessToken = "tok"))
        val c = controller(store, RecordingApi(404))
        assertEquals(PomodoroController.StartResult.LOCAL, c.start(null, PomodoroEngine.PRESETS[1]))
        assertEquals(45 * min, store.current().activeTimers.single().focusTargetMs)
        assertEquals(false, store.current().pomodoroServer)
        // A named favorite that does not exist is still refused.
        assertEquals(PomodoroController.StartResult.NO_ACTIVITY, c.start("missing", PomodoroEngine.PRESETS[0]))
    }

    // ---------------------------------------------------------------------------- UI wiring (source) ----

    @Test
    fun deck_offers_unfiltered_quick_start_and_new_entry_edge() {
        val deck = File("src/main/java/dev/chronoweave/wear/ui/deck/DeckScreen.kt").readText()
        assertTrue(deck.contains("onStartFree()"))
        assertTrue(deck.contains("R.string.new_entry_button"))
        assertTrue("express pill no longer depends on favorites", deck.contains("if (!pairCta) {\n                    item(key = \"express\")"))
        val active = deck.indexOf("items(state.activeTimers")
        assertTrue("active timers stay first", active in 0 until deck.indexOf("key = \"express\""))

        val main = File("src/main/java/dev/chronoweave/wear/ui/MainActivity.kt").readText()
        for (needle in listOf("composable(Routes.NEW_ENTRY)", "composable(Routes.PICK_PROJECT)", "composable(Routes.PICK_TAG)")) {
            assertTrue(needle, main.contains(needle))
        }
        assertTrue(main.contains("popBackStack(Routes.DECK, inclusive = false)"))

        val pomo = File("src/main/java/dev/chronoweave/wear/ui/pomodoro/PomodoroScreen.kt").readText()
        assertFalse("Start is never disabled for a missing favorite", pomo.contains("enabled = activity != null"))
        assertTrue(pomo.contains("onStart(activity?.id, preset)"))
    }

    @Test
    fun new_strings_are_localized() {
        val es = File("src/main/res/values/strings.xml").readText()
        val en = File("src/main/res/values-en/strings.xml").readText()
        for (key in listOf(
            "free_timer", "express_start_free_a11y", "new_entry_button", "new_entry_title", "unfiltered", "by_project",
            "by_tag", "project_count", "tag_count", "favorite_count", "no_projects", "no_tags", "projects_title",
            "tags_title", "projects_empty", "tags_empty", "start_target_gone",
        )) {
            assertTrue("es $key", es.contains("name=\"$key\""))
            assertTrue("en $key", en.contains("name=\"$key\""))
        }
        assertTrue(es.contains(">Tiempo libre<"))
        assertTrue(es.contains(">+ Nuevo<"))
        assertTrue(en.contains(">Free timer<"))
        assertTrue(en.contains(">+ New<"))
        assertTrue(es.contains(">Sin proyectos sincronizados<"))
        assertTrue(en.contains(">No synced tags<"))
    }
}
