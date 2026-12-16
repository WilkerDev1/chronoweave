package dev.chronoweave.wear

import dev.chronoweave.wear.data.InMemoryStateStore
import dev.chronoweave.wear.data.PomodoroEngine
import dev.chronoweave.wear.data.PomodoroPhase
import dev.chronoweave.wear.data.SyncChannel
import dev.chronoweave.wear.data.TimerRepository
import dev.chronoweave.wear.data.TimerState
import dev.chronoweave.wear.data.WearQuickActivity
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.data.WearTimer
import dev.chronoweave.wear.sync.ActionRequestDto
import dev.chronoweave.wear.sync.DirectSyncClient
import dev.chronoweave.wear.sync.PairExchangeResponseDto
import dev.chronoweave.wear.sync.PomodoroController
import dev.chronoweave.wear.sync.Reconciler
import dev.chronoweave.wear.sync.SyncEngine
import dev.chronoweave.wear.sync.SyncOutcome
import dev.chronoweave.wear.sync.SyncScheduler
import dev.chronoweave.wear.sync.WearProtocol
import dev.chronoweave.wear.sync.WearServerApi
import dev.chronoweave.wear.sync.parseSnapshotEnvelope
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException

/** Regressions for the Wear OS audit findings H1 (reconcile), H2 (Pomodoro server calls) and H3 (snapshot GET 401). */
class AuditFixesTest {

    private val min = 60_000L
    private val fav = WearQuickActivity("q1", "Lectura", "#165879", icon = "📚")

    private val focusSession = """{"phase":"focus","block_id":"srv-block","cycle_index":2,"cycles_per_long_break":4,"entry_id":"srv-7",
        "focus_seconds":1500,"short_seconds":300,"long_seconds":1200,"paused":false,"remaining_seconds":1500}"""

    /** Scripted server: each call pops the next response for its path (the last one repeats). */
    private class FakeServer : WearServerApi {
        val calls = mutableListOf<Triple<String, String, String?>>() // path, token, idempotency key / body
        val responses = mutableMapOf<String, ArrayDeque<DirectSyncClient.Result>>()
        var refreshCalls = 0
        var refreshResult: PairExchangeResponseDto? = PairExchangeResponseDto("fresh-tok", "fresh-rt")

        fun script(path: String, vararg r: DirectSyncClient.Result) { responses[path] = ArrayDeque(r.toList()) }

        private fun next(path: String, token: String, key: String?): DirectSyncClient.Result {
            calls += Triple(path, token, key)
            val q = responses[path] ?: return DirectSyncClient.Result.HttpError(500, "")
            return if (q.size > 1) q.removeFirst() else q.first()
        }

        override fun getPomodoro(baseUrl: String, token: String) = next(WearProtocol.HTTP_POMODORO, token, null)
        override fun postPomodoro(baseUrl: String, token: String, path: String, body: String, idempotencyKey: String?) =
            next(path, token, idempotencyKey)
        override fun exchangePairCode(baseUrl: String, code: String) = PairExchangeResponseDto("tok")
        override fun fetchSnapshot(baseUrl: String, token: String) = next(WearProtocol.HTTP_SNAPSHOT, token, null)
        override fun postAction(baseUrl: String, token: String, action: ActionRequestDto) =
            next(WearProtocol.HTTP_ACTION, token, action.clientActionId)
        override fun refresh(baseUrl: String, refreshToken: String): PairExchangeResponseDto? {
            refreshCalls++
            return refreshResult
        }
    }

    private fun ok(body: String) = DirectSyncClient.Result.Ok(200, body)
    private fun http(code: Int, body: String = "") = DirectSyncClient.Result.HttpError(code, body)
    private val offline = DirectSyncClient.Result.NetworkError(IOException("timeout"))

    private fun paired() = WearState(serverUrl = "https://s", accessToken = "old-tok", refreshToken = "rt", quickActivities = listOf(fav))

    private fun controller(store: InMemoryStateStore, api: FakeServer, blockIds: Iterator<String> = generateSequence(1) { it + 1 }.map { "block-$it" }.iterator()): PomodoroController {
        var seq = 0
        val repo = TimerRepository(store, clock = { 1_000_000L }, newActionId = { "act-000${++seq}" })
        val refresher = SyncEngine(
            scope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.Dispatchers.Unconfined), store = store, bridge = null,
            direct = api, scheduler = NoScheduler, onStateChanged = {},
        )
        return PomodoroController(
            store = store, repo = repo, api = api, syncNow = {}, onSignal = {}, onStateChanged = {},
            clock = { 1_000_000L }, newBlockId = { blockIds.next() },
            refreshToken = { stale -> refresher.refreshAccessToken(stale) },
        )
    }

    private object NoScheduler : SyncScheduler {
        override fun scheduleCatchUp() {}
        override fun cancelCatchUp() {}
    }

    // ------------------------------------------------------------------------------------------------- H1 ----

    @Test
    fun h1_local_focus_block_survives_an_older_idle_server_session_and_gets_the_server_entry_id() {
        val now = 2_000_000L
        val localTimer = WearTimer("local-act-0001", "Lectura", "#165879", TimerState.RUNNING, 0L, now - 5 * min, quickActivityId = "q1", clientRef = "act-0001")
        val localFocus = PomodoroEngine.startLocal(null, PomodoroEngine.PRESETS[0], localTimer.id, "q1", now - 5 * min)
        val state = WearState(serverUrl = "https://s", accessToken = "tok", quickActivities = listOf(fav), activeTimers = listOf(localTimer), pomodoro = localFocus)

        // The server acked the START (entry srv-42, client_ref act-0001) but its Pomodoro is an older idle session.
        val snap = parseSnapshotEnvelope(
            """{"server_time_ms":$now,"active_timers":[{"entry_id":"srv-42","name":"Lectura","state":"running","elapsed_ms":300000,
               "running_since_ms":${now - 5 * min},"quick_activity_id":"q1","client_ref":"act-0001"}],
               "quick_activities":[{"id":"q1","name":"Lectura","color":"#165879"}],
               "pomodoro":{"phase":"idle","block_id":"old-block","cycle_index":3,"focus_seconds":1500,"remaining_seconds":0}}""",
        )!!
        val out = Reconciler.apply(state, snap, now, SyncChannel.DIRECT)

        val p = out.pomodoro!!
        assertEquals(PomodoroPhase.FOCUS, p.phase)
        assertTrue(p.local)
        assertEquals("srv-42", p.entryId)
        assertEquals(localFocus.blockId, p.blockId)
        assertEquals("srv-42", PomodoroEngine.linkedTimer(p, out.activeTimers)?.id)
    }

    @Test
    fun h1_a_newer_active_server_session_or_the_same_block_settling_still_wins() {
        val now = 2_000_000L
        val localFocus = PomodoroEngine.startLocal(null, PomodoroEngine.PRESETS[0], "local-act-0001", "q1", now)
        val state = WearState(serverUrl = "https://s", accessToken = "tok", quickActivities = listOf(fav), pomodoro = localFocus)
        val newer = parseSnapshotEnvelope("""{"server_time_ms":$now,"pomodoro":$focusSession}""")!!
        assertEquals("srv-block", Reconciler.apply(state, newer, now, SyncChannel.DIRECT).pomodoro!!.blockId)

        val serverFocus = state.copy(pomodoro = localFocus.copy(local = false, blockId = "srv-block", entryId = "srv-7"))
        val settled = parseSnapshotEnvelope(
            """{"server_time_ms":$now,"pomodoro":{"phase":"idle","block_id":"srv-block","cycle_index":3,"focus_seconds":1500,"remaining_seconds":0}}""",
        )!!
        val out = Reconciler.apply(serverFocus, settled, now, SyncChannel.DIRECT).pomodoro!!
        assertEquals(PomodoroPhase.IDLE, out.phase)
        assertTrue(out.isBreakReady)
    }

    // ------------------------------------------------------------------------------------------------- H2 ----

    @Test
    fun h2_start_refreshes_the_token_once_on_401_and_retries_with_the_same_block_id() = runTest {
        val store = InMemoryStateStore(paired())
        val api = FakeServer().apply {
            script(WearProtocol.HTTP_POMODORO_START, http(401), DirectSyncClient.Result.Ok(201, """{"session":$focusSession}"""))
        }
        val c = controller(store, api)
        assertEquals(PomodoroController.StartResult.SERVER, c.start("q1", PomodoroEngine.PRESETS[0]))

        assertEquals(1, api.refreshCalls)
        assertEquals(listOf("old-tok", "fresh-tok"), api.calls.map { it.second })
        assertEquals(listOf("block-1", "block-1"), api.calls.map { it.third })
        val s = store.current()
        assertEquals("fresh-tok", s.accessToken)
        assertEquals("fresh-rt", s.refreshToken)
        assertEquals("srv-7", s.pomodoro!!.entryId)
        assertTrue(s.pendingActions.isEmpty())
    }

    @Test
    fun h2_break_skip_reset_and_get_refresh_the_token_on_401() = runTest {
        val idle = """{"session":{"phase":"idle","block_id":"srv-block","cycle_index":2,"focus_seconds":1500,"remaining_seconds":0}}"""
        val shortBreak = """{"session":{"phase":"short_break","block_id":"srv-block","cycle_index":2,"focus_seconds":1500,"short_seconds":300,"remaining_seconds":300}}"""
        for ((path, body) in listOf(
            WearProtocol.HTTP_POMODORO_BREAK to shortBreak,
            WearProtocol.HTTP_POMODORO_SKIP to idle,
            WearProtocol.HTTP_POMODORO_RESET to idle,
        )) {
            val start = WearState(serverUrl = "https://s", accessToken = "old-tok", refreshToken = "rt", quickActivities = listOf(fav), pomodoroServer = true,
                pomodoro = PomodoroEngine.startLocal(null, PomodoroEngine.PRESETS[0], "srv-7", "q1", 0L).copy(local = false, phase = PomodoroPhase.IDLE, remainingMs = 0L, blockId = "srv-block"))
            val store = InMemoryStateStore(start)
            val api = FakeServer().apply { script(path, http(401), ok(body)) }
            val c = controller(store, api)
            when (path) {
                WearProtocol.HTTP_POMODORO_BREAK -> c.startBreak()
                WearProtocol.HTTP_POMODORO_SKIP -> c.skipBreak()
                else -> c.reset()
            }
            assertEquals(path, 1, api.refreshCalls)
            assertEquals(path, listOf("old-tok", "fresh-tok"), api.calls.map { it.second })
            assertFalse(path, store.current().pomodoro!!.local)
        }

        val store = InMemoryStateStore(paired().copy(pomodoroServer = true))
        val api = FakeServer().apply { script(WearProtocol.HTTP_POMODORO, http(401), ok("""{"session":$focusSession}""")) }
        controller(store, api).refresh()
        assertEquals(1, api.refreshCalls)
        assertEquals("srv-7", store.current().pomodoro!!.entryId)
    }

    @Test
    fun h2_start_409_adopts_the_running_server_session_instead_of_a_local_block() = runTest {
        val store = InMemoryStateStore(paired())
        val api = FakeServer().apply {
            script(WearProtocol.HTTP_POMODORO_START, http(409, """{"error":{"code":"conflict","message":"busy","current":$focusSession}}"""))
        }
        val c = controller(store, api)
        assertEquals(PomodoroController.StartResult.SERVER, c.start("q1", PomodoroEngine.PRESETS[0]))
        val s = store.current()
        assertFalse(s.pomodoro!!.local)
        assertEquals("srv-block", s.pomodoro!!.blockId)
        assertEquals("srv-7", s.pomodoro!!.entryId)
        assertEquals(PomodoroPhase.FOCUS, s.pomodoro!!.phase)
        assertTrue("no duplicate local START queued", s.pendingActions.isEmpty())
        assertTrue(s.activeTimers.isEmpty())
    }

    @Test
    fun h2_network_errors_retry_with_a_stable_block_id_and_never_mint_a_second_block() = runTest {
        val store = InMemoryStateStore(paired())
        val api = FakeServer().apply {
            script(WearProtocol.HTTP_POMODORO_START, offline, offline, DirectSyncClient.Result.Ok(201, """{"session":$focusSession}"""))
        }
        val c = controller(store, api)
        // Lost twice: immediate idempotent retry, then the local countdown (offline mode).
        assertEquals(PomodoroController.StartResult.LOCAL, c.start("q1", PomodoroEngine.PRESETS[0]))
        assertEquals(listOf("block-1", "block-1"), api.calls.map { it.third })

        // Same intent once the network is back: the very same block id, so the server dedupes it.
        c.stop()
        assertEquals(PomodoroController.StartResult.SERVER, c.start("q1", PomodoroEngine.PRESETS[0]))
        assertEquals(listOf("block-1", "block-1", "block-1"), api.calls.map { it.third })

        // A confirmed start clears it: the next block gets a fresh id.
        api.script(WearProtocol.HTTP_POMODORO_START, DirectSyncClient.Result.Ok(201, """{"session":$focusSession}"""))
        c.start("q1", PomodoroEngine.PRESETS[0])
        assertEquals("block-2", api.calls.last().third)
    }

    // ------------------------------------------------------------------------------------------------- H3 ----

    @Test
    fun h3_direct_snapshot_get_refreshes_once_on_401_then_applies_the_200() = runTest {
        val store = InMemoryStateStore(paired().copy(quickActivities = emptyList()))
        val api = FakeServer().apply {
            script(
                WearProtocol.HTTP_SNAPSHOT,
                http(401),
                ok("""{"server_time_ms":1000,"today_total_ms":60000,"quick_activities":[{"id":"q1","name":"Lectura","color":"#165879","icon":"📚"}]}"""),
            )
        }
        val engine = SyncEngine(
            scope = backgroundScope, store = store, bridge = null, direct = api, scheduler = NoScheduler, onStateChanged = {},
            clock = { 5_000L },
        )
        assertEquals(SyncOutcome.SYNCED_DIRECT, engine.syncNow())
        assertEquals(1, api.refreshCalls)
        assertEquals(listOf("old-tok", "fresh-tok"), api.calls.map { it.second })
        val s = store.current()
        assertEquals("fresh-tok", s.accessToken)
        assertNull(s.lastSyncError)
        assertEquals("📚", s.quickActivities.single().icon)
        assertEquals(60_000L, s.todayTotalMs)
    }

    @Test
    fun h3_failed_refresh_reports_auth_without_looping() = runTest {
        val store = InMemoryStateStore(paired())
        val api = FakeServer().apply {
            script(WearProtocol.HTTP_SNAPSHOT, http(401))
            refreshResult = null
        }
        val engine = SyncEngine(backgroundScope, store, null, api, NoScheduler, {}, clock = { 5_000L })
        assertEquals(SyncOutcome.OFFLINE, engine.syncNow())
        assertEquals(1, api.refreshCalls)
        assertEquals(1, api.calls.size)
        assertEquals(SyncEngine.ERR_AUTH, store.current().lastSyncError)
    }
}
