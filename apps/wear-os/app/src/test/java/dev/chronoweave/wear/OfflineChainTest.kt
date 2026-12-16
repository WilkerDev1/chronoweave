package dev.chronoweave.wear

import dev.chronoweave.wear.data.ChronoStore
import dev.chronoweave.wear.data.DraftKind
import dev.chronoweave.wear.data.InMemoryStateStore
import dev.chronoweave.wear.data.PendingWearAction
import dev.chronoweave.wear.data.TimerRepository
import dev.chronoweave.wear.data.TimerState
import dev.chronoweave.wear.data.WearActionType
import dev.chronoweave.wear.data.WearCaps
import dev.chronoweave.wear.data.WearDraft
import dev.chronoweave.wear.data.WearProject
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.data.WearTag
import dev.chronoweave.wear.data.WearTimer
import dev.chronoweave.wear.sync.ActionRequestDto
import dev.chronoweave.wear.sync.DirectSyncClient
import dev.chronoweave.wear.sync.PairExchangeResponseDto
import dev.chronoweave.wear.sync.SyncEngine
import dev.chronoweave.wear.sync.SyncNotice
import dev.chronoweave.wear.sync.SyncScheduler
import dev.chronoweave.wear.sync.WearProtocol
import dev.chronoweave.wear.sync.WearServerApi
import dev.chronoweave.wear.sync.WireJson
import dev.chronoweave.wear.sync.toRequest
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.builtins.ListSerializer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException

/**
 * The spec's offline chain — start → adjust → project → tag → title → mark → note → pause → stop — done in airplane
 * mode with another clock running, a process restart in between, and then delivered by HTTP or by the phone, with
 * a refused title, a lost ack and an older receiver.
 */
class OfflineChainTest {

    private val min = 60_000L
    private val t0 = 1_797_426_000_000L
    private val project = WearProject("11111111-1111-4111-8111-111111111111", "Diseño", "#FFAF91")
    private val tag = WearTag("22222222-2222-4222-8222-222222222222", "planos", "#A5D3B7")
    private val other = WearTimer("srv-other", "Correo", "#9CC4D9", TimerState.RUNNING, 0, t0 - 30 * min, revision = 3, tagIds = emptyList(), spanStartEpochMs = t0 - 30 * min)

    private object NoScheduler : SyncScheduler {
        override fun scheduleCatchUp() {}
        override fun cancelCatchUp() {}
    }

    private fun base(caps: Int = WearCaps.EDIT or WearCaps.OFFLINE_REPLAY) = WearState(
        serverUrl = "https://s", accessToken = "tok", projects = listOf(project), tags = listOf(tag),
        activeTimers = listOf(other), capsDirect = caps, capsPhone = caps,
    )

    /** Builds the whole chain offline; returns the store as a restarted process would read it back. */
    private suspend fun chain(caps: Int = WearCaps.EDIT or WearCaps.OFFLINE_REPLAY): InMemoryStateStore {
        var now = t0
        var seq = 0
        val store = InMemoryStateStore(base(caps))
        val repo = TimerRepository(store, clock = { now }, newActionId = { "c${++seq}" })
        val id = repo.startFree("Tiempo libre")!!.selectedTimerId!!
        now += 1 * min; repo.adjust(id, 10 * min)
        now += 1 * min; repo.assignProject(id, project.id)
        now += 1 * min; repo.assignTag(id, tag.id, add = true)
        now += 1 * min
        val title = WearDraft("d1", DraftKind.TITLE, id, "Tiempo libre", "Revisión de planos", entryRef = "c1")
        repo.keepDraft(title)
        repo.saveDraft(title)
        now += 1 * min; repo.bookmark(id)
        now += 1 * min
        val note = WearDraft("d2", DraftKind.NOTE, id, "Revisión de planos", "Falta la medida del patio.", entryRef = "c1")
        repo.keepDraft(note)
        repo.saveDraft(note)
        now += 30 * min; repo.pause(id)
        now += 50 * min; repo.stop(id)

        // Process death: everything the watch knows comes back from what was persisted.
        val s = store.current()
        val json = ChronoStore.StoreJson
        val timers = json.decodeFromString(ListSerializer(WearTimer.serializer()), json.encodeToString(ListSerializer(WearTimer.serializer()), s.activeTimers))
        val queue = json.decodeFromString(ListSerializer(PendingWearAction.serializer()), json.encodeToString(ListSerializer(PendingWearAction.serializer()), s.pendingActions))
        val drafts = json.decodeFromString(ListSerializer(WearDraft.serializer()), json.encodeToString(ListSerializer(WearDraft.serializer()), s.drafts))
        return InMemoryStateStore(s.copy(activeTimers = timers, pendingActions = queue, drafts = drafts))
    }

    private val order = listOf(
        WearActionType.START, WearActionType.ADJUST, WearActionType.ASSIGN, WearActionType.ASSIGN, WearActionType.TITLE,
        WearActionType.BOOKMARK, WearActionType.NOTE, WearActionType.PAUSE, WearActionType.STOP,
    )

    @Test
    fun the_chain_is_queued_in_order_with_original_times_and_survives_a_restart() = runTest {
        val s = chain().current()
        assertEquals(order, s.pendingActions.map { it.type })
        assertEquals((1..9).map { "c$it" }, s.pendingActions.map { it.clientActionId })
        assertEquals("the other clock is untouched", listOf(other), s.activeTimers)
        assertTrue("saved texts leave no draft behind", s.drafts.isEmpty())
        // Every gesture keeps its own time, and the edits address the START by reference (no revision for a local entry).
        assertEquals(s.pendingActions.map { it.clientTsMs }.sorted(), s.pendingActions.map { it.clientTsMs })
        for (a in s.pendingActions.drop(1)) {
            val r = a.toRequest(offline = true)
            assertNull("${a.type}: ${r.validationError()}", r.validationError())
            assertEquals("c1", r.entryClientRef)
            assertNull(r.entryId)
            assertNull(r.ifRevision)
            assertTrue(r.encode().size < WearProtocol.MAX_ACTION_BYTES)
        }
    }

    /** Server that acks every action with a fresh snapshot (the other clock only: ours was stopped). */
    private class Server(private val failFirst: Set<String> = emptySet(), private val refuse: Map<String, Int> = emptyMap()) : WearServerApi {
        val posted = mutableListOf<ActionRequestDto>()
        private val failed = HashSet<String>()

        override fun postAction(baseUrl: String, token: String, action: ActionRequestDto): DirectSyncClient.Result {
            posted += action
            if (action.clientActionId in failFirst && failed.add(action.clientActionId)) {
                return DirectSyncClient.Result.NetworkError(IOException("ack lost"))
            }
            refuse[action.clientActionId]?.let { return DirectSyncClient.Result.HttpError(it, """{"error":"invalid"}""") }
            return DirectSyncClient.Result.Ok(200, snapshot(action.clientActionId))
        }

        override fun fetchSnapshot(baseUrl: String, token: String) = DirectSyncClient.Result.Ok(200, snapshot(null))
        override fun exchangePairCode(baseUrl: String, code: String) = PairExchangeResponseDto("tok")
        override fun refresh(baseUrl: String, refreshToken: String): PairExchangeResponseDto? = null
        override fun getPomodoro(baseUrl: String, token: String) = DirectSyncClient.Result.HttpError(404, "")
        override fun postPomodoro(baseUrl: String, token: String, path: String, body: String, idempotencyKey: String?) =
            DirectSyncClient.Result.HttpError(404, "")

        private fun snapshot(acked: String?) = """{"v":1,"server_time_ms":${1_797_426_000_000L + 120 * 60_000L},"wear_caps":3,
            "active_timers":[{"entry_id":"srv-other","name":"Correo","color":"#9CC4D9","state":"running","elapsed_ms":${150 * 60_000L},"tag_ids":[],"revision":3}],
            "acked_action_ids":[${acked?.let { "\"$it\"" } ?: ""}]}"""
    }

    private fun engine(store: InMemoryStateStore, api: WearServerApi, now: Long) = SyncEngine(
        scope = CoroutineScope(Dispatchers.Unconfined), store = store, bridge = null, direct = api,
        scheduler = NoScheduler, onStateChanged = {}, clock = { now },
    )

    @Test
    fun two_hours_later_http_replays_every_gesture_in_order_with_its_original_time() = runTest {
        val store = chain()
        val queued = store.current().pendingActions
        val server = Server()
        engine(store, server, t0 + 120 * min).syncNow()
        assertEquals(order.map { it.wire }, server.posted.map { it.action })
        assertEquals(queued.map { it.clientTsMs }, server.posted.map { it.clientTsMs })
        assertTrue("held gestures ask the server to keep their time", server.posted.all { it.offline == true })
        assertEquals(listOf("Revisión de planos", "Falta la medida del patio."), server.posted.mapNotNull { it.text })
        val after = store.current()
        assertTrue(after.pendingActions.isEmpty())
        assertEquals(listOf("srv-other"), after.activeTimers.map { it.id })
        assertTrue(after.drafts.isEmpty())
    }

    @Test
    fun a_refused_title_returns_as_a_draft_and_the_rest_keeps_flowing() = runTest {
        val store = chain()
        val server = Server(refuse = mapOf("c5" to 422))
        val sync = engine(store, server, t0 + 120 * min)
        val notice = async(start = kotlinx.coroutines.CoroutineStart.UNDISPATCHED) { sync.notices.first() }
        sync.syncNow()
        assertEquals(SyncNotice.EDIT_REJECTED, notice.await())
        assertEquals(9, server.posted.size)
        val after = store.current()
        assertTrue(after.pendingActions.isEmpty())
        val draft = after.drafts.single()
        assertEquals(DraftKind.TITLE, draft.kind)
        assertTrue(draft.rejected)
        assertEquals("Revisión de planos", draft.text)
        assertEquals("c1", draft.entryRef)
    }

    @Test
    fun a_lost_ack_is_retried_with_the_same_key_and_never_doubles_a_note() = runTest {
        val store = chain()
        val server = Server(failFirst = setOf("c7"))
        engine(store, server, t0 + 120 * min).syncNow()
        // Stopped at the lost ack: the note and what follows stay queued, untouched.
        assertEquals(listOf("c7", "c8", "c9"), store.current().pendingActions.map { it.clientActionId })
        engine(store, server, t0 + 125 * min).syncNow()
        assertEquals(2, server.posted.count { it.clientActionId == "c7" })
        assertEquals("one note, never a second key", 0, server.posted.count { it.action == "note" && it.clientActionId != "c7" })
        assertTrue(store.current().pendingActions.isEmpty())
    }

    @Test
    fun an_older_receiver_never_gets_an_edit_and_keeps_it_queued() = runTest {
        val store = chain(caps = 0)
        val queue = store.current().pendingActions
        val sendable = SyncEngine.dispatchable(queue, caps = 0)
        assertEquals(listOf(WearActionType.START, WearActionType.ADJUST, WearActionType.BOOKMARK, WearActionType.PAUSE, WearActionType.STOP), sendable.map { it.type })
        // And never asked to keep an old time it does not understand.
        assertFalse(SyncEngine.replaysOffline(queue.first(), caps = 0, now = t0 + 120 * min))
        assertTrue(SyncEngine.replaysOffline(queue.first(), caps = WearCaps.OFFLINE_REPLAY, now = t0 + 120 * min))
    }

    @Test
    fun through_the_phone_acks_and_a_rejection_settle_the_same_way() = runTest {
        val store = chain()
        val queue = store.current().pendingActions
        val sync = engine(store, Server(), t0 + 120 * min)
        val ids = queue.map { it.clientActionId }.filter { it != "c5" }.joinToString(",") { "\"$it\"" }
        val snap = WireJson.decodeFromString(
            dev.chronoweave.wear.sync.SnapshotDto.serializer(),
            """{"server_time_ms":${t0 + 120 * min},"wear_caps":3,"acked_action_ids":[$ids],"rejected_action_ids":["c5"],
               "active_timers":[{"entry_id":"srv-other","name":"Correo","state":"running","elapsed_ms":${150 * min},"tag_ids":[],"revision":3}]}""",
        )
        sync.applyRemoteSnapshot(snap)
        val after = store.current()
        assertTrue(after.pendingActions.isEmpty())
        assertEquals(3, after.capsPhone)
        assertEquals("Revisión de planos", after.drafts.single().text)
    }
}
