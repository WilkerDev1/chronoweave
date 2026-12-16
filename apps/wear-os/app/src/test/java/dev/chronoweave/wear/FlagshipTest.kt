package dev.chronoweave.wear

import dev.chronoweave.wear.data.EmojiIcon
import dev.chronoweave.wear.data.ExpressStart
import dev.chronoweave.wear.data.InMemoryStateStore
import dev.chronoweave.wear.data.OledAccent
import dev.chronoweave.wear.data.PomodoroEngine
import dev.chronoweave.wear.data.PomodoroEvent
import dev.chronoweave.wear.data.PomodoroPhase
import dev.chronoweave.wear.data.PomodoroPreset
import dev.chronoweave.wear.data.PomodoroTone
import dev.chronoweave.wear.data.SyncChannel
import dev.chronoweave.wear.data.TimeMath
import dev.chronoweave.wear.data.TimerRepository
import dev.chronoweave.wear.data.TimerState
import dev.chronoweave.wear.data.WearActionType
import dev.chronoweave.wear.data.WearPomodoro
import dev.chronoweave.wear.data.WearQuickActivity
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.data.WearTimer
import dev.chronoweave.wear.sync.DirectSyncClient
import dev.chronoweave.wear.sync.PomodoroApi
import dev.chronoweave.wear.sync.PomodoroController
import dev.chronoweave.wear.sync.Reconciler
import dev.chronoweave.wear.sync.WearProtocol
import dev.chronoweave.wear.sync.parsePomodoroState
import dev.chronoweave.wear.sync.parseSnapshotEnvelope
import dev.chronoweave.wear.sync.toModel
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Front E: Express Start, Pomodoro companion, emoji marks, synced OLED accent and protocol compatibility. */
class FlagshipTest {

    private val min = 60_000L
    private val fav = WearQuickActivity("q1", "Lectura", "#165879", icon = "📚")
    private val fav2 = WearQuickActivity("q2", "Código", "#943B20", icon = "target")

    private fun timer(id: String, elapsedMs: Long, running: Boolean, now: Long, qa: String? = "q1") = WearTimer(
        id = id, title = "Lectura", colorHex = "#165879",
        state = if (running) TimerState.RUNNING else TimerState.PAUSED,
        accumulatedMs = if (running) 0L else elapsedMs,
        runningSinceEpochMs = if (running) now - elapsedMs else now,
        quickActivityId = qa,
    )

    // ------------------------------------------------------------------------------------ emoji marks ----

    @Test
    fun emoji_helper_accepts_real_emoji_and_rejects_words() {
        for (ok in listOf("📚", "🍅", "⏱️", "👩‍💻", "🇪🇸", "👍🏽", "1️⃣", "⭐", "☕", "🎯")) {
            assertEquals(ok, ok, EmojiIcon.displayable(ok))
        }
        assertEquals("🎓", EmojiIcon.displayable("  🎓 "))
        for (bad in listOf(null, "", "   ", "target", "book", "A", "12", "📚 Leer", "🍅🍅🍅", "#", "✓ ok")) {
            assertNull("$bad", EmojiIcon.displayable(bad))
        }
    }

    // ------------------------------------------------------------------------------------ OLED accent ----

    @Test
    fun oled_accent_guard_enforces_format_contrast_and_no_violet() {
        assertEquals(OledAccent.COPPER_EMBER, OledAccent.resolve(null))
        assertEquals(OledAccent.COPPER_EMBER, OledAccent.resolve("not-a-color"))
        assertEquals(OledAccent.COPPER_EMBER, OledAccent.resolve("#FFF"))
        // Mineral Sage and Warm Ochre are bright enough on #000000.
        assertEquals(0xFFA5D3B7.toInt(), OledAccent.resolve("#A5D3B7"))
        assertEquals(0xFFF7C464.toInt(), OledAccent.resolve("#f7c464"))
        // Deep web tones fail the 5:1 contrast on OLED black.
        assertEquals(OledAccent.COPPER_EMBER, OledAccent.resolve("#943B20"))
        assertEquals(OledAccent.COPPER_EMBER, OledAccent.resolve("#165879"))
        // Violet / purple / magenta are never allowed, however bright.
        assertEquals(OledAccent.COPPER_EMBER, OledAccent.resolve("#C9A7FF"))
        assertEquals(OledAccent.COPPER_EMBER, OledAccent.resolve("#FF80FF"))
        assertTrue(OledAccent.contrastOnBlack(0xFFFFAF91.toInt()) >= 5.0)
        assertTrue(OledAccent.contrastOnBlack(0xFFFFFFFF.toInt()) > 20.0)
        assertFalse(OledAccent.isViolet(0xFFFFAF91.toInt()))
        assertFalse(OledAccent.isViolet(0xFFDDDDDD.toInt())) // grey has no hue
    }

    // ---------------------------------------------------------------------------- protocol compatibility ----

    private val legacySnapshot = """{"v":1,"server_time_ms":1765800000000,"today_total_ms":0,
        "active_timers":[{"entry_id":"e1","name":"Lectura","state":"running","elapsed_ms":60000,"quick_activity_id":"q1"}],
        "quick_activities":[{"id":"q1","name":"Lectura","color":"#165879","icon":"📚"},{"id":"q2","name":"Código","icon":"target"}],
        "goals_summary":[]}"""

    @Test
    fun legacy_snapshot_parses_without_new_fields_and_keeps_local_personalization() {
        val snap = parseSnapshotEnvelope(legacySnapshot)!!
        assertNull(snap.accentDarkHex)
        assertNull(snap.pomodoro)
        val before = WearState(serverUrl = "https://s", accentDarkHex = "#A5D3B7")
        val after = Reconciler.apply(before, snap, 1_765_800_000_000, SyncChannel.PHONE)
        assertEquals("#A5D3B7", after.accentDarkHex) // an older server never wipes the accent
        assertNull(after.pomodoro)
        // The running timer inherits its favorite's emoji when the entry itself carries none.
        assertEquals("📚", after.activeTimers.single().icon)
        assertEquals("target", after.quickActivities[1].icon) // kept raw; the UI falls back to the dot
    }

    @Test
    fun flagship_snapshot_maps_icon_accent_and_pomodoro_with_skew() {
        val body = legacySnapshot
            .replace("\"quick_activity_id\":\"q1\"}", "\"quick_activity_id\":\"q1\",\"icon\":\"🔥\"}")
            .replace("\"goals_summary\":[]", "\"goals_summary\":[],\"accent_dark_hex\":\"#A5D3B7\",\"pomodoro\":{\"phase\":\"focus\",\"cycle_index\":2,\"cycles_per_long_break\":4,\"focus_seconds\":1500,\"short_seconds\":300,\"long_seconds\":1200,\"entry_id\":\"e1\",\"due_at_ms\":1765801440000,\"remaining_seconds\":1440}")
        val snap = parseSnapshotEnvelope(body)!!
        val localNow = 1_765_800_000_000 + 5_000 // watch clock 5 s ahead
        val s = Reconciler.apply(WearState(serverUrl = "https://s"), snap, localNow, SyncChannel.DIRECT)
        assertEquals("🔥", s.activeTimers.single().icon)
        assertEquals("#A5D3B7", s.accentDarkHex)
        assertEquals(true, s.pomodoroServer)
        val p = s.pomodoro!!
        assertEquals(PomodoroPhase.FOCUS, p.phase)
        assertEquals(2, p.cycleIndex)
        assertEquals(1_765_801_440_000 + 5_000, p.dueAtEpochMs) // shifted onto the local clock
        assertFalse(p.local)
        // Remaining comes from the linked entry's real segments: 25 min - 1 min elapsed.
        assertEquals(24 * min, PomodoroEngine.remainingMs(p, s.activeTimers, localNow))
        assertEquals(2, PomodoroEngine.displayBlock(p))
    }

    @Test
    fun server_session_response_with_rfc3339_due_at_parses() {
        val dto = parsePomodoroState(
            """{"session":{"id":"x","block_id":"b","cycle_index":1,"cycles_per_long_break":4,"phase":"long_break","entry_id":null,
               "focus_seconds":1500,"short_seconds":300,"long_seconds":1200,"due_at":"2025-12-15T12:20:00Z","paused":false,
               "remaining_seconds":1200,"version":7,"updated_at":"2025-12-15T12:00:00Z"},"started":{"id":"ignored"}}""",
        )!!
        val p = dto.toModel(0L, 1_765_800_000_000)!!
        assertEquals(PomodoroPhase.LONG_BREAK, p.phase)
        assertEquals(1_765_801_200_000, p.dueAtEpochMs)
        assertNull(parsePomodoroState("""{"session":null}"""))
        assertNull(parsePomodoroState("<html>404</html>"))
        assertNull(parsePomodoroState("""{"session":{"phase":"nap","focus_seconds":1500}}""")?.toModel(0L, 0L))
    }

    @Test
    fun local_pomodoro_entry_id_is_remapped_when_the_start_is_acked() {
        val now = 1_765_800_000_000
        val local = PomodoroEngine.startLocal(null, PomodoroEngine.PRESETS[0], "local-start-0001", "q1", now)
        val before = WearState(serverUrl = "https://s", pomodoro = local)
        val snap = parseSnapshotEnvelope(
            """{"server_time_ms":$now,"active_timers":[{"entry_id":"srv-1","name":"Lectura","state":"running","elapsed_ms":0,"client_ref":"start-0001","quick_activity_id":"q1"}],"quick_activities":[{"id":"q1","name":"Lectura"}]}""",
        )!!
        val after = Reconciler.apply(before, snap, now, SyncChannel.PHONE)
        assertEquals("srv-1", after.pomodoro!!.entryId)
        assertTrue(after.pomodoro!!.local)
    }

    // --------------------------------------------------------------------------------- Pomodoro engine ----

    @Test
    fun focus_countdown_follows_pauses_and_completion_advances_the_cycle_once() {
        val t0 = 1_000_000L
        val preset = PomodoroPreset(25, 5)
        var p = PomodoroEngine.startLocal(null, preset, "t1", "q1", t0)
        // 10 min worked, then paused: the countdown freezes at 15:00 and the ring turns ochre.
        val paused = timer("t1", 10 * min, running = false, now = t0 + 30 * min)
        assertEquals(15 * min, PomodoroEngine.remainingMs(p, listOf(paused), t0 + 30 * min))
        assertEquals(PomodoroTone.PAUSED, PomodoroEngine.tone(p, listOf(paused)))
        assertNull("no alarm while paused", PomodoroEngine.dueAt(p, listOf(paused), t0 + 30 * min))
        assertNull(PomodoroEngine.evaluate(p, listOf(paused), t0 + 30 * min).event)

        // Resumed and reaches 25 min of real work (+30 s overrun before anyone looked).
        val now = t0 + 60 * min
        val running = timer("t1", 25 * min + 30_000, running = true, now = now)
        assertEquals(PomodoroTone.FOCUS, PomodoroEngine.tone(p, listOf(running)))
        val step = PomodoroEngine.evaluate(p, listOf(running), now)
        assertEquals(PomodoroEvent.FOCUS_DONE, step.event)
        assertEquals("t1", step.stopTimerId)
        assertEquals(30_000L, step.overrunMs)
        p = step.pomodoro!!
        assertTrue(p.isBreakReady)
        assertEquals(2, p.cycleIndex)
        assertEquals(1, PomodoroEngine.displayBlock(p)) // "¡Bloque hecho! · 1/4"
        assertEquals(1f, PomodoroEngine.progress(p, emptyList(), now))
        assertEquals(PomodoroPhase.SHORT_BREAK, PomodoroEngine.breakPhase(p))
        // Re-evaluating never completes the same block twice.
        assertNull(PomodoroEngine.evaluate(p, emptyList(), now + min).event)
    }

    @Test
    fun breaks_run_to_due_and_the_set_ends_with_a_long_break() {
        val now = 5_000_000L
        val base = WearPomodoro(PomodoroPhase.IDLE, cycleIndex = 1, focusMs = 25 * min, shortMs = 5 * min, longMs = 20 * min, remainingMs = 0L)
        // cycle wrapped to 1 → the 4th block just finished → long break.
        val long = PomodoroEngine.startBreak(base, now)
        assertEquals(PomodoroPhase.LONG_BREAK, long.phase)
        assertEquals(now + 20 * min, long.dueAtEpochMs)
        assertEquals(PomodoroTone.BREAK, PomodoroEngine.tone(long, emptyList()))
        assertEquals(4, PomodoroEngine.displayBlock(long))
        assertEquals(0.5f, PomodoroEngine.progress(long, emptyList(), now + 10 * min), 0.001f)
        val done = PomodoroEngine.evaluate(long, emptyList(), now + 20 * min)
        assertEquals(PomodoroEvent.BREAK_DONE, done.event)
        assertEquals(PomodoroPhase.IDLE, done.pomodoro!!.phase)
        assertFalse(done.pomodoro!!.isBreakReady) // ready for the next focus
        // Skip a pending break: straight to ready, cycle untouched.
        val short = base.copy(cycleIndex = 3)
        assertEquals(PomodoroPhase.SHORT_BREAK, PomodoroEngine.breakPhase(short))
        val skipped = PomodoroEngine.skip(short)
        assertEquals(PomodoroPhase.IDLE, skipped.phase)
        assertEquals(3, skipped.cycleIndex)
        assertEquals(25 * min, skipped.remainingMs)
    }

    @Test
    fun local_block_cancels_when_its_timer_is_stopped_elsewhere() {
        val p = PomodoroEngine.startLocal(null, PomodoroEngine.PRESETS[1], "t1", "q1", 0L)
        val step = PomodoroEngine.evaluate(p, emptyList(), 10 * min)
        assertEquals(PomodoroEvent.FOCUS_CANCELLED, step.event)
        assertEquals(1, step.pomodoro!!.cycleIndex) // not counted
        assertEquals(45 * min, step.pomodoro!!.remainingMs)
    }

    @Test
    fun block_on_an_already_running_timer_counts_from_its_start() {
        val now = 10_000_000L
        val t = timer("t1", 40 * min, running = true, now = now)
        val p = PomodoroEngine.startLocal(null, PomodoroEngine.PRESETS[0], "t1", "q1", now, baseElapsedMs = 40 * min)
        assertEquals(25 * min, PomodoroEngine.remainingMs(p, listOf(t), now))
        assertEquals(now + 25 * min, PomodoroEngine.dueAt(p, listOf(t), now))
    }

    @Test
    fun countdown_format_is_tabular_and_rounds_up() {
        assertEquals("25:00", TimeMath.countdown(25 * min))
        assertEquals("24:59", TimeMath.countdown(25 * min - 1_000))
        assertEquals("00:01", TimeMath.countdown(1))
        assertEquals("00:00", TimeMath.countdown(0))
        assertEquals("1:00:00", TimeMath.countdown(60 * min))
    }

    // ---------------------------------------------------------------------------------- express start ----

    @Test
    fun express_start_targets_the_first_idle_favorite() {
        val s = WearState(serverUrl = "https://s", quickActivities = listOf(fav, fav2))
        assertEquals("q1", ExpressStart.target(s)?.id)
        val running = s.copy(activeTimers = listOf(timer("t1", min, true, 10 * min)))
        assertEquals("q2", ExpressStart.target(running)?.id)
        val all = running.copy(activeTimers = running.activeTimers + timer("t2", min, true, 10 * min, qa = "q2"))
        assertNull(ExpressStart.target(all))
        assertNull(ExpressStart.target(WearState(serverUrl = "https://s")))
    }

    // ------------------------------------------------------------------------------ Pomodoro controller ----

    private class FakeApi(var startCode: Int, var stateBody: String = """{"session":null}""") : PomodoroApi {
        val calls = mutableListOf<String>()
        override fun getPomodoro(baseUrl: String, token: String): DirectSyncClient.Result {
            calls += "GET"
            return if (startCode == 404) DirectSyncClient.Result.HttpError(404, "") else DirectSyncClient.Result.Ok(200, stateBody)
        }
        override fun postPomodoro(baseUrl: String, token: String, path: String, body: String, idempotencyKey: String?): DirectSyncClient.Result {
            calls += path
            return if (startCode in 200..299) DirectSyncClient.Result.Ok(startCode, stateBody) else DirectSyncClient.Result.HttpError(startCode, "")
        }
    }

    private fun controller(store: InMemoryStateStore, api: FakeApi?, now: () -> Long, signals: MutableList<PomodoroEvent>): Pair<PomodoroController, TimerRepository> {
        var seq = 0
        val repo = TimerRepository(store, clock = now, newActionId = { "act-000${++seq}" })
        return PomodoroController(
            store = store, repo = repo, api = api, syncNow = {}, onSignal = { signals += it }, onStateChanged = {},
            clock = now, newBlockId = { "block-1" },
        ) to repo
    }

    @Test
    fun older_server_404_falls_back_to_a_local_countdown_linked_to_a_normal_timer() = runTest {
        var now = 1_000_000L
        val store = InMemoryStateStore(WearState(serverUrl = "https://s", accessToken = "tok", quickActivities = listOf(fav)))
        val api = FakeApi(404)
        val signals = mutableListOf<PomodoroEvent>()
        val (c, _) = controller(store, api, { now }, signals)

        assertEquals(PomodoroController.StartResult.LOCAL, c.start("q1", PomodoroEngine.PRESETS[0]))
        assertEquals(listOf(WearProtocol.HTTP_POMODORO_START), api.calls)
        var s = store.current()
        assertEquals(false, s.pomodoroServer)
        val t = s.activeTimers.single()
        assertEquals(25 * min, t.focusTargetMs) // the START carries the focus target like a radial-dial block
        assertEquals(WearActionType.START, s.pendingActions.single().type)
        assertEquals(t.id, s.pomodoro!!.entryId)
        assertTrue(s.pomodoro!!.local)

        // Next start never asks the old server again.
        c.stop()
        assertEquals(1, api.calls.size)

        // Restart and complete: overrun trimmed, timer stopped, one pulse.
        c.start("q1", PomodoroEngine.PRESETS[0])
        assertEquals(1, api.calls.size)
        now += 25 * min + 20_000
        assertEquals(PomodoroEvent.FOCUS_DONE, c.checkDue())
        assertNull(c.checkDue())
        s = store.current()
        assertTrue(s.pomodoro!!.isBreakReady)
        assertEquals(listOf(PomodoroEvent.FOCUS_DONE), signals)
        val types = s.pendingActions.map { it.type }
        assertTrue(types.containsAll(listOf(WearActionType.ADJUST, WearActionType.STOP)))
        assertEquals(-20L, s.pendingActions.last { it.type == WearActionType.ADJUST }.adjustDeltaSecs)

        // Break → due → back to ready, with the distinct break pulse.
        c.startBreak()
        assertEquals(PomodoroPhase.SHORT_BREAK, store.current().pomodoro!!.phase)
        now += 5 * min
        assertEquals(PomodoroEvent.BREAK_DONE, c.checkDue())
        assertEquals(listOf(PomodoroEvent.FOCUS_DONE, PomodoroEvent.BREAK_DONE), signals)
        assertEquals(PomodoroPhase.IDLE, store.current().pomodoro!!.phase)
    }

    @Test
    fun supporting_server_owns_the_session() = runTest {
        val now = 1_765_800_000_000
        val store = InMemoryStateStore(WearState(serverUrl = "https://s", accessToken = "tok", quickActivities = listOf(fav)))
        val api = FakeApi(
            200,
            """{"session":{"phase":"focus","block_id":"block-1","cycle_index":1,"cycles_per_long_break":4,"entry_id":"srv-9",
               "focus_seconds":2700,"short_seconds":900,"long_seconds":1200,"due_at":"2025-12-15T12:45:00Z","paused":false,"remaining_seconds":2700},
               "started":{"id":"srv-9"},"stopped":[]}""",
        )
        val (c, _) = controller(store, api, { now }, mutableListOf())
        assertEquals(PomodoroController.StartResult.SERVER, c.start("q1", PomodoroEngine.PRESETS[1]))
        val s = store.current()
        assertEquals(true, s.pomodoroServer)
        assertFalse(s.pomodoro!!.local)
        assertEquals("srv-9", s.pomodoro!!.entryId)
        assertEquals(45 * min, s.pomodoro!!.focusMs)
        assertTrue("no local START queued: the server created the entry", s.pendingActions.isEmpty())
    }

    @Test
    fun phone_only_pairing_uses_the_local_mode_without_http() = runTest {
        val store = InMemoryStateStore(WearState(serverUrl = "https://s", quickActivities = listOf(fav)))
        val api = FakeApi(200)
        val (c, _) = controller(store, api, { 0L }, mutableListOf())
        assertEquals(PomodoroController.StartResult.LOCAL, c.start("q1", PomodoroEngine.PRESETS[2]))
        assertTrue(api.calls.isEmpty())
        assertEquals(50 * min, store.current().pomodoro!!.focusMs)
        assertEquals(PomodoroController.StartResult.NO_ACTIVITY, c.start("missing", PomodoroEngine.PRESETS[0]))
    }

    @Test
    fun local_store_round_trips_new_fields() {
        val s = WearState(
            serverUrl = "https://s",
            activeTimers = listOf(timer("t1", min, true, 10 * min).copy(icon = "📚")),
            quickActivities = listOf(fav),
            pomodoro = PomodoroEngine.startLocal(null, PomodoroEngine.PRESETS[0], "t1", "q1", 0L),
        )
        val json = dev.chronoweave.wear.data.ChronoStore.StoreJson
        val p = json.decodeFromString(WearPomodoro.serializer(), json.encodeToString(WearPomodoro.serializer(), s.pomodoro!!))
        assertEquals(s.pomodoro, p)
        val t = json.decodeFromString(WearTimer.serializer(), json.encodeToString(WearTimer.serializer(), s.activeTimers[0]))
        assertEquals("📚", t.icon)
        // Old persisted timers (no icon key) still decode.
        val old = json.decodeFromString(WearTimer.serializer(), """{"id":"x","title":"T","colorHex":"#FFAF91","state":"RUNNING","accumulatedMs":0,"runningSinceEpochMs":1}""")
        assertNull(old.icon)
        assertNotNull(old)
    }

    // ------------------------------------------------------------- phone relay hardening (real hardware) ----

    @Test
    fun blank_stale_phone_snapshot_never_wipes_valid_watch_data() {
        val now = 1_765_800_000_000
        val pending = dev.chronoweave.wear.data.PendingWearAction("act-00000001", WearActionType.PAUSE, timerId = "t1", clientTsMs = now)
        val before = WearState(
            serverUrl = "https://s",
            activeTimers = listOf(timer("t1", 5 * min, true, now)),
            quickActivities = listOf(fav),
            goals = listOf(dev.chronoweave.wear.data.WearGoalSummary("g", "Meta", dev.chronoweave.wear.data.GoalPeriod.DAY, 0L, 60 * min)),
            pendingActions = listOf(pending),
            todayTotalMs = 15 * min,
        )
        val blank = parseSnapshotEnvelope("""{"server_time_ms":$now,"today_total_ms":0,"active_timers":[],"quick_activities":[],"goals_summary":[],"acked_action_ids":["act-00000001"],"stale":true,"pending_phone_actions":1}""")!!
        assertTrue(Reconciler.isBlankStale(blank))
        val after = Reconciler.apply(before, blank, now + 1_000, SyncChannel.PHONE)
        assertEquals(before.activeTimers, after.activeTimers)
        assertEquals(before.quickActivities, after.quickActivities)
        assertEquals(before.goals, after.goals)
        assertEquals(15 * min, after.todayTotalMs)
        assertTrue(after.pendingActions.single().phoneAcked) // the phone's queue owns it now
        assertEquals(dev.chronoweave.wear.sync.SyncEngine.ERR_OFFLINE, after.lastSyncError)

        // A blank but FRESH snapshot is the truth (everything stopped elsewhere) and does apply.
        val fresh = parseSnapshotEnvelope("""{"server_time_ms":$now,"today_total_ms":0,"active_timers":[],"quick_activities":[],"goals_summary":[]}""")!!
        assertFalse(Reconciler.isBlankStale(fresh))
        assertTrue(Reconciler.apply(before, fresh, now, SyncChannel.PHONE).activeTimers.isEmpty())
        // A stale snapshot WITH data (phone offline, cached copy) still applies as before.
        val cached = parseSnapshotEnvelope(legacySnapshot.replace("\"goals_summary\":[]", "\"goals_summary\":[],\"stale\":true"))!!
        assertFalse(Reconciler.isBlankStale(cached))
        assertEquals("e1", Reconciler.apply(before, cached, now, SyncChannel.PHONE).activeTimers.single().id)
    }
}
