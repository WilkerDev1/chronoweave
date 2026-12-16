package dev.chronoweave.wear

import dev.chronoweave.wear.data.InMemoryStateStore
import dev.chronoweave.wear.data.PendingWearAction
import dev.chronoweave.wear.data.StartGrace
import dev.chronoweave.wear.data.SyncChannel
import dev.chronoweave.wear.data.TimerEngine
import dev.chronoweave.wear.data.TimerRepository
import dev.chronoweave.wear.data.TimerState
import dev.chronoweave.wear.data.WearActionType
import dev.chronoweave.wear.data.WearQuickActivity
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.sync.ActionRequestDto
import dev.chronoweave.wear.sync.DirectSyncClient
import dev.chronoweave.wear.sync.PairExchangeResponseDto
import dev.chronoweave.wear.sync.Reconciler
import dev.chronoweave.wear.sync.SyncEngine
import dev.chronoweave.wear.sync.SyncNotice
import dev.chronoweave.wear.sync.SyncScheduler
import dev.chronoweave.wear.sync.WearProtocol
import dev.chronoweave.wear.sync.WearServerApi
import dev.chronoweave.wear.sync.WireJson
import dev.chronoweave.wear.sync.parseSnapshotEnvelope
import dev.chronoweave.wear.sync.toRequest
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Wave 4 · Watch 6 Classic tactile superpowers: «Empecé hace…» (start grace) and «Marca este momento» (bookmark). */
@OptIn(ExperimentalCoroutinesApi::class)
class Wave4TactileTest {

    private val sec = 1_000L
    private val min = 60_000L
    private val t0 = 1_797_424_000_000L
    private var now = t0
    private var seq = 0
    private val fav = WearQuickActivity("qa-read", "Lectura", "#FFAF91")

    private fun initial() = WearState(serverUrl = "https://s", quickActivities = listOf(fav))
    private fun repo(store: InMemoryStateStore) =
        TimerRepository(store, clock = { now }, newActionId = { "act-%04d".format(++seq) })

    // ------------------------------------------------------------------------------------ «Empecé hace…» ----

    @Test
    fun grace_window_opens_only_on_a_real_local_creation_for_five_monotonic_seconds() = runTest {
        val store = InMemoryStateStore(initial())
        val repo = repo(store)
        val mono = 50_000L

        val free = StartGrace.fromMutation(repo.startFree("Tiempo libre"), mono)!!
        assertEquals("local-act-0001", free.timerId)
        assertEquals("act-0001", free.clientRef)
        assertEquals(mono + StartGrace.WINDOW_MS, free.expiresElapsedRealtimeMs)
        assertTrue(free.isActive(mono + 4_999))
        assertFalse(free.isActive(mono + 5_000))
        assertEquals(1_000L, free.remainingMs(mono + 4_000))

        // A favorite start creates a clock too…
        val favStart = repo.start("qa-read")
        assertNotNull(StartGrace.fromMutation(favStart, mono))
        // …but focusing the already-running favorite does not, and neither does resuming it.
        assertNull(StartGrace.fromMutation(repo.start("qa-read"), mono))
        repo.pause(favStart!!.selectedTimerId!!)
        assertNull(StartGrace.fromMutation(repo.start("qa-read"), mono)) // RESUME, not a creation
        assertNull(StartGrace.fromMutation(null, mono)) // failure (target gone)
        assertNull(StartGrace.fromMutation(repo.pause(free.timerId), mono))
    }

    @Test
    fun latest_start_wins() = runTest {
        val store = InMemoryStateStore(initial())
        val repo = repo(store)
        val first = StartGrace.fromMutation(repo.startFree("A"), 0L)!!
        val second = StartGrace.fromMutation(repo.startFree("B"), 1_000L)!!
        // The ViewModel keeps one window: the newer start replaces the older and its later expiry stands.
        val window = listOf(first, second).last()
        assertEquals("local-act-0002", window.timerId)
        assertFalse(window.matches(store.current().timer(first.timerId)!!))
    }

    @Test
    fun bezel_math_rewinds_one_minute_per_notch_and_never_moves_the_start_into_the_future() {
        assertEquals(60_000L, StartGrace.deltaForSteps(-1, 0L)) // counter-clockwise: started 1 min earlier
        assertEquals(120_000L, StartGrace.deltaForSteps(-2, 5 * sec))
        assertNull(StartGrace.deltaForSteps(1, 59 * sec)) // < 60 s counted: forward is blocked
        assertEquals(-60_000L, StartGrace.deltaForSteps(1, 60 * sec))
        assertEquals(-120_000L, StartGrace.deltaForSteps(3, 130 * sec)) // only whole minutes already counted
        assertNull(StartGrace.deltaForSteps(0, 10 * min))
    }

    @Test
    fun two_notches_back_rewind_the_start_by_two_minutes_and_sync_as_plus_120_seconds() = runTest {
        val store = InMemoryStateStore(initial())
        val repo = repo(store)
        val grace = StartGrace.fromMutation(repo.startFree("Tiempo libre"), 0L)!!
        now = t0 + 10 * sec
        repeat(2) {
            val t = grace.resolve(store.current().activeTimers)!!
            repo.adjust(t.id, StartGrace.deltaForSteps(-1, t.currentElapsedMs(now))!!)
        }
        val t = grace.resolve(store.current().activeTimers)!!
        assertEquals(TimerState.RUNNING, t.state)
        assertEquals(130 * sec, t.currentElapsedMs(now))
        assertEquals(t0 - 2 * min, StartGrace.sinceEpochMs(t, now)) // «Desde» = now − adjusted elapsed
        val adjust = store.current().pendingActions.last()
        assertEquals(WearActionType.ADJUST, adjust.type)
        assertEquals(120L, adjust.adjustDeltaSecs) // the two notches coalesce into one +120 s round-trip
        assertEquals(120L, adjust.toRequest().adjustDeltaSecs)

        // Forward undoes one minute; once under a minute, forward is refused and the start stays in the past.
        now = t0 + 20 * sec
        repo.adjust(t.id, StartGrace.deltaForSteps(1, t.currentElapsedMs(now))!!)
        val after = store.current().timer(t.id)!!
        assertEquals(80 * sec, after.currentElapsedMs(now))
        assertTrue(StartGrace.sinceEpochMs(after, now) <= now)
    }

    @Test
    fun forward_on_a_fresh_clock_is_clamped() = runTest {
        val store = InMemoryStateStore(initial())
        val repo = repo(store)
        val grace = StartGrace.fromMutation(repo.startFree("Tiempo libre"), 0L)!!
        now = t0 + 30 * sec
        val t = grace.resolve(store.current().activeTimers)!!
        assertNull(StartGrace.deltaForSteps(1, t.currentElapsedMs(now)))
        assertEquals(listOf(WearActionType.START), store.current().pendingActions.map { it.type })
    }

    @Test
    fun grace_expires_and_is_cancelled_by_pause_or_stop() = runTest {
        val store = InMemoryStateStore(initial())
        val repo = repo(store)
        val grace = StartGrace.fromMutation(repo.startFree("Tiempo libre"), 0L)!!
        assertTrue(grace.isLive(store.current().activeTimers, 1_000L))
        assertFalse(grace.isLive(store.current().activeTimers, 5_000L)) // expired

        repo.pause(grace.timerId)
        assertFalse(grace.isLive(store.current().activeTimers, 1_000L)) // paused: cancelled
        repo.resume(grace.timerId)
        repo.stop(grace.timerId)
        assertNull(grace.resolve(store.current().activeTimers))
        assertFalse(grace.isLive(store.current().activeTimers, 1_000L)) // stopped: cancelled
    }

    @Test
    fun grace_follows_the_timer_when_its_local_id_becomes_the_server_uuid() = runTest {
        val store = InMemoryStateStore(initial())
        val repo = repo(store)
        val grace = StartGrace.fromMutation(repo.startFree("Tiempo libre"), 0L)!!
        val serverId = "0f8fad5b-d9cb-469f-a165-70867728950e"
        val snap = parseSnapshotEnvelope(
            """{"server_time_ms":$t0,"active_timers":[{"entry_id":"$serverId","name":"Tiempo libre","state":"running",
               "elapsed_ms":0,"client_ref":"act-0001"}],"acked_action_ids":["act-0001"]}""",
        )!!
        store.update { Reconciler.apply(it, snap, t0, SyncChannel.DIRECT) }
        val t = grace.resolve(store.current().activeTimers)
        assertEquals(serverId, t?.id)
        assertTrue(grace.isLive(store.current().activeTimers, 1_000L))
    }

    // ---------------------------------------------------------------------------- «Marca este momento» ----

    @Test
    fun bookmark_queues_one_action_without_touching_the_clock() = runTest {
        val store = InMemoryStateStore(initial())
        val repo = repo(store)
        val id = repo.startFree("Tiempo libre")!!.selectedTimerId!!
        now = t0 + 37 * min + 12 * sec
        val before = store.current().activeTimers

        val m = repo.bookmark(id)!!
        assertEquals(before, store.current().activeTimers) // state, elapsed and anchors untouched
        assertEquals(WearActionType.BOOKMARK, m.action!!.type)
        assertEquals(now, m.bookmark!!.atEpochMs)
        assertEquals(37L, m.bookmark!!.elapsedMs / min) // banner «+37m»

        // Paused or unknown: nothing is queued (the detail and row only offer it while running).
        repo.pause(id)
        val queued = store.current().pendingActions.size
        assertNull(repo.bookmark(id))
        assertNull(repo.bookmark("nope"))
        assertEquals(queued, store.current().pendingActions.size)
    }

    @Test
    fun offline_queue_keeps_start_adjust_bookmark_stop_and_never_coalesces_across_a_bookmark() = runTest {
        val store = InMemoryStateStore(initial())
        val repo = repo(store)
        val id = repo.startFree("Tiempo libre")!!.selectedTimerId!!
        now += 5 * sec
        repo.adjust(id, min)
        repo.bookmark(id)
        repo.bookmark(id) // same minute, second gesture: its own action
        repo.adjust(id, min) // must NOT merge into the first adjust across the bookmarks
        repo.stop(id)

        val q = store.current().pendingActions
        assertEquals(
            listOf(WearActionType.START, WearActionType.ADJUST, WearActionType.BOOKMARK, WearActionType.BOOKMARK, WearActionType.ADJUST, WearActionType.STOP),
            q.map { it.type },
        )
        assertEquals(listOf(60L, 60L), q.filter { it.type == WearActionType.ADJUST }.map { it.adjustDeltaSecs })
        assertEquals(q.size, q.map { it.clientActionId }.toSet().size) // one stable id per gesture

        // Replaying the queue on top of an empty snapshot keeps the bookmark a no-op for the clock.
        val replayed = Reconciler.apply(store.current(), parseSnapshotEnvelope("""{"server_time_ms":$now,"active_timers":[]}""")!!, now, SyncChannel.DIRECT)
        assertEquals(q.map { it.clientActionId }, replayed.pendingActions.map { it.clientActionId })
    }

    @Test
    fun wire_contract_uses_entry_client_ref_while_local_then_entry_id() = runTest {
        val store = InMemoryStateStore(initial())
        val repo = repo(store)
        val id = repo.startFree("Tiempo libre")!!.selectedTimerId!!
        val mark = repo.bookmark(id)!!.action!!

        val local = mark.toRequest()
        assertNull(local.validationError())
        val json = WireJson.parseToJsonElement(local.encode().toString(Charsets.UTF_8)).jsonObject
        assertEquals(setOf("client_action_id", "action", "entry_client_ref", "client_ts_ms"), json.keys)
        assertEquals("bookmark", json["action"]!!.jsonPrimitive.content)
        assertEquals("act-0001", json["entry_client_ref"]!!.jsonPrimitive.content) // the START's client_action_id

        val serverId = "0f8fad5b-d9cb-469f-a165-70867728950e"
        val synced = mark.copy(timerId = serverId).toRequest()
        val json2 = WireJson.parseToJsonElement(synced.encode().toString(Charsets.UTF_8)).jsonObject
        assertEquals(setOf("client_action_id", "action", "entry_id", "client_ts_ms"), json2.keys)
        assertEquals(serverId, json2["entry_id"]!!.jsonPrimitive.content)

        // Exactly one reference, and no favorite / project / tag / delta / focus.
        assertEquals("entry", synced.copy(entryClientRef = "act-0001").validationError())
        assertEquals("entry", synced.copy(entryId = null).validationError())
        assertEquals("quick_activity_id", synced.copy(quickActivityId = "qa-read").validationError())
        assertEquals("adjust_delta_secs", synced.copy(adjustDeltaSecs = 60).validationError())
        assertEquals("project_id", synced.copy(projectId = "p").validationError())
        assertEquals("focus_target_secs", synced.copy(focusTargetSecs = 60).validationError())
        // A favorite's id on the pending action never leaks into the bookmark request.
        assertNull(mark.copy(quickActivityId = "qa-read").toRequest().quickActivityId)
    }

    @Test
    fun canonical_example_parses_as_a_valid_request() {
        val dto = WireJson.decodeFromString(
            ActionRequestDto.serializer(),
            """{"action":"bookmark","entry_client_ref":"start-42","client_action_id":"mark-0073","client_ts_ms":1797424920000}""",
        )
        assertNull(dto.validationError())
    }

    // ------------------------------------------------------------------------- old receivers (no loops) ----

    /** Scripted server recording every POSTed action request. */
    private class ScriptedServer(val onAction: (ActionRequestDto) -> DirectSyncClient.Result) : WearServerApi {
        val posted = mutableListOf<ActionRequestDto>()
        var snapshot = """{"server_time_ms":1,"active_timers":[]}"""
        override fun exchangePairCode(baseUrl: String, code: String) = PairExchangeResponseDto("tok")
        override fun fetchSnapshot(baseUrl: String, token: String) = DirectSyncClient.Result.Ok(200, snapshot)
        override fun postAction(baseUrl: String, token: String, action: ActionRequestDto): DirectSyncClient.Result {
            posted += action
            return onAction(action)
        }
        override fun refresh(baseUrl: String, refreshToken: String): PairExchangeResponseDto? = null
        override fun getPomodoro(baseUrl: String, token: String) = DirectSyncClient.Result.HttpError(404, "")
        override fun postPomodoro(baseUrl: String, token: String, path: String, body: String, idempotencyKey: String?) =
            DirectSyncClient.Result.HttpError(404, "")
    }

    private object NoScheduler : SyncScheduler {
        override fun scheduleCatchUp() = Unit
        override fun cancelCatchUp() = Unit
    }

    private val serverId = "0f8fad5b-d9cb-469f-a165-70867728950e"
    private fun snapshotWithTimer(startRef: String) =
        """{"server_time_ms":$t0,"active_timers":[{"entry_id":"$serverId","name":"Tiempo libre","state":"running","elapsed_ms":0,"client_ref":"$startRef"}]}"""

    @Test
    fun old_server_400_drops_the_bookmark_once_reports_incompatibility_and_delivers_the_rest_in_order() = runTest {
        val store = InMemoryStateStore(initial().copy(accessToken = "tok"))
        val repo = repo(store)
        val id = repo.startFree("Tiempo libre")!!.selectedTimerId!!
        repo.bookmark(id)
        repo.adjust(id, min)
        repo.stop(id)
        val api = ScriptedServer { a ->
            when (a.action) {
                "bookmark" -> DirectSyncClient.Result.HttpError(400, """{"error":{"code":"bad_request","message":"unknown variant `bookmark`"}}""")
                "start" -> DirectSyncClient.Result.Ok(200, snapshotWithTimer("act-0001"))
                else -> DirectSyncClient.Result.Ok(200, """{"server_time_ms":$t0,"active_timers":[]}""")
            }
        }
        val engine = SyncEngine(backgroundScope, store, null, api, NoScheduler, {}, clock = { t0 + 10 * sec })
        val notices = mutableListOf<SyncNotice>()
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { engine.notices.collect { notices += it } }

        engine.syncNow()
        assertEquals(listOf("start", "bookmark", "adjust", "stop"), api.posted.map { it.action })
        // Exactly one reference on the wire (the START's client ref within this pass, the server id afterwards).
        assertTrue((api.posted[1].entryId == null) != (api.posted[1].entryClientRef == null))
        assertNull(api.posted[1].validationError())
        assertTrue(store.current().pendingActions.isEmpty())
        assertEquals(listOf(SyncNotice.BOOKMARK_UNSUPPORTED), notices)

        engine.syncNow() // nothing left: the bookmark is never retried
        assertEquals(1, api.posted.count { it.action == "bookmark" })
    }

    @Test
    fun current_server_422_is_a_plain_rejection() = runTest {
        val store = InMemoryStateStore(initial().copy(accessToken = "tok"))
        val repo = repo(store)
        val id = repo.startFree("Tiempo libre")!!.selectedTimerId!!
        repo.bookmark(id)
        val api = ScriptedServer { a ->
            if (a.action == "bookmark") DirectSyncClient.Result.HttpError(422, """{"error":{"code":"validation_failed","message":"timer paused"}}""")
            else DirectSyncClient.Result.Ok(200, snapshotWithTimer("act-0001"))
        }
        val engine = SyncEngine(backgroundScope, store, null, api, NoScheduler, {}, clock = { t0 + 10 * sec })
        val notices = mutableListOf<SyncNotice>()
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { engine.notices.collect { notices += it } }
        engine.syncNow()
        engine.syncNow()
        assertEquals(1, api.posted.count { it.action == "bookmark" })
        assertEquals(listOf(SyncNotice.BOOKMARK_REJECTED), notices)
    }

    @Test
    fun unsupported_detection_and_phone_give_up_are_bounded() {
        assertTrue(WearProtocol.isUnsupportedActionRejection(400, ""))
        assertTrue(WearProtocol.isUnsupportedActionRejection(422, "action: unknown variant `bookmark`"))
        assertFalse(WearProtocol.isUnsupportedActionRejection(422, "outside window"))
        assertFalse(WearProtocol.isUnsupportedActionRejection(404, "unknown variant"))
        val stop = PendingWearAction("act-9999", WearActionType.STOP, timerId = "e", clientTsMs = 1L)
        assertNull(SyncEngine.bookmarkNotice(stop, 400, ""))

        // An old phone bridge never acks «bookmark»: after MAX_PHONE_BOOKMARK_SENDS spaced resends it is dropped.
        val now = 10 * min
        val sent = now - SyncEngine.PHONE_RESEND_MS - 1
        val mark = PendingWearAction("act-0005", WearActionType.BOOKMARK, timerId = "e", clientTsMs = 1L, sentAtMs = sent)
        val stuck = mark.copy(phoneSends = SyncEngine.MAX_PHONE_BOOKMARK_SENDS)
        assertEquals(
            setOf("act-0005"),
            SyncEngine.unackedPhoneBookmarks(listOf(stuck, stop.copy(phoneSends = 9, sentAtMs = sent)), now),
        )
        assertTrue(SyncEngine.unackedPhoneBookmarks(listOf(mark.copy(phoneSends = 2)), now).isEmpty())
        assertTrue(SyncEngine.unackedPhoneBookmarks(listOf(stuck.copy(phoneAcked = true)), now).isEmpty())
        assertTrue(SyncEngine.unackedPhoneBookmarks(listOf(stuck.copy(sentAtMs = now - 1_000)), now).isEmpty())
        // Direct-HTTP failures (attempts) never count as phone sends.
        assertTrue(SyncEngine.unackedPhoneBookmarks(listOf(mark.copy(attempts = 10)), now).isEmpty())
    }

    @Test
    fun local_ids_are_remapped_on_queued_bookmarks() = runTest {
        val store = InMemoryStateStore(initial())
        val repo = repo(store)
        val id = repo.startFree("Tiempo libre")!!.selectedTimerId!!
        repo.bookmark(id)
        assertEquals(TimerEngine.localTimerId("act-0001"), store.current().pendingActions.last().timerId)
        val snap = parseSnapshotEnvelope(snapshotWithTimer("act-0001").dropLast(1) + ""","acked_action_ids":["act-0001"]}""")!!
        val next = Reconciler.apply(store.current(), snap, t0, SyncChannel.DIRECT)
        val mark = next.pendingActions.single()
        assertEquals(WearActionType.BOOKMARK, mark.type)
        assertEquals(serverId, mark.timerId)
        assertEquals(serverId, mark.toRequest().entryId)
    }
}
