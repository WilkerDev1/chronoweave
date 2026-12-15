package dev.chronoweave.wear

import dev.chronoweave.wear.data.InMemoryStateStore
import dev.chronoweave.wear.data.PendingWearAction
import dev.chronoweave.wear.data.RepositoryEffects
import dev.chronoweave.wear.data.SyncChannel
import dev.chronoweave.wear.data.TimerRepository
import dev.chronoweave.wear.data.TimerState
import dev.chronoweave.wear.data.WearActionType
import dev.chronoweave.wear.data.WearQuickActivity
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.sync.Reconciler
import dev.chronoweave.wear.sync.SnapshotDto
import dev.chronoweave.wear.sync.SyncEngine
import dev.chronoweave.wear.sync.TimerDto
import dev.chronoweave.wear.sync.parseSnapshotEnvelope
import dev.chronoweave.wear.sync.toRequest
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class OfflineQueueTest {

    private val min = 60_000L
    private var now = 0L
    private var seq = 0
    private val queued = mutableListOf<PendingWearAction>()

    private fun repo(store: InMemoryStateStore) = TimerRepository(
        store = store,
        effects = object : RepositoryEffects {
            override fun onActionQueued(state: WearState, action: PendingWearAction) { queued += action }
        },
        clock = { now },
        newActionId = { "act-${++seq}" },
    )

    private fun initial() = WearState(
        serverUrl = "http://10.0.0.88:4311",
        quickActivities = listOf(WearQuickActivity("qa-read", "Lectura", "#FFAF91"), WearQuickActivity("qa-code", "Código", "#A5D3B7")),
    )

    @Test
    fun actionsApplyInstantlyAndQueueWithStableIds() = runTest {
        val store = InMemoryStateStore(initial())
        val repo = repo(store)
        repo.start("qa-read")
        now = 2 * min
        repo.start("qa-code")
        val read = store.current().activeTimers.first()
        now = 5 * min
        repo.pause(read.id)

        val s = store.current()
        assertEquals(TimerState.PAUSED, s.timer(read.id)!!.state)
        assertEquals(5 * min, s.timer(read.id)!!.accumulatedMs)
        assertEquals(listOf("act-1", "act-2", "act-3"), s.pendingActions.map { it.clientActionId })
        assertEquals(listOf(WearActionType.START, WearActionType.START, WearActionType.PAUSE), s.pendingActions.map { it.type })
        assertEquals(3, queued.size)
        // Wire payload: local ids carry the START's client id so the server can resolve them.
        val req = s.pendingActions[2].toRequest()
        assertEquals("pause", req.action)
        assertEquals("act-1", req.entryClientRef)
        assertEquals(null, req.entryId) // a watch-local id never reaches the server as entry_id
        assertEquals(5 * min, req.clientTsMs)
    }

    @Test
    fun unpairDropsAccountDataAndQueuedActions() = runTest {
        val store = InMemoryStateStore(initial().copy(accessToken = "a", refreshToken = "r", privacyMode = true))
        repo(store).start("qa-read") // queued, would otherwise reach the next paired account
        val out = store.current().signedOut()
        assertFalse(out.isPaired)
        assertTrue(out.activeTimers.isEmpty() && out.quickActivities.isEmpty() && out.pendingActions.isEmpty())
        assertEquals("http://10.0.0.88:4311", out.serverUrl)
        assertTrue(out.privacyMode)
    }

    @Test
    fun undoStopWhileHeldDropsTheStopWithoutNetwork() = runTest {
        val store = InMemoryStateStore(initial())
        val repo = repo(store)
        repo.start("qa-read")
        now = min
        repo.start("qa-code")
        now = 3 * min
        val first = store.current().activeTimers.first()
        val m = repo.stop(first.id)!!
        assertEquals(1, store.current().activeTimers.size)
        assertTrue(repo.undoStop(m))
        val s = store.current()
        assertEquals(listOf(first.id, s.activeTimers[1].id), s.activeTimers.map { it.id })
        assertTrue(s.timer(first.id)!!.isRunning)
        assertEquals(3 * min, s.timer(first.id)!!.currentElapsedMs(now))
        now = 4 * min
        assertEquals(4 * min, store.current().timer(first.id)!!.currentElapsedMs(now)) // keeps running after Undo
        assertFalse(s.pendingActions.any { it.type == WearActionType.STOP })
    }

    @Test
    fun stopsAreHeldForTheUndoWindowAndOrderIsPreserved() {
        val q = listOf(
            PendingWearAction("1", WearActionType.PAUSE, timerId = "a", clientTsMs = 0),
            PendingWearAction("2", WearActionType.STOP, timerId = "b", clientTsMs = 10_000),
            PendingWearAction("3", WearActionType.RESUME, timerId = "a", clientTsMs = 11_000),
        )
        assertEquals(listOf("1"), SyncEngine.flushablePrefix(q, now = 12_000).map { it.clientActionId })
        assertEquals(listOf("1", "2", "3"), SyncEngine.flushablePrefix(q, now = 16_000).map { it.clientActionId })
    }

    @Test
    fun reconcileReplaysUnackedActionsAndRemapsLocalIds() = runTest {
        val store = InMemoryStateStore(initial())
        val repo = repo(store)
        repo.start("qa-read") // act-1 at t=0
        now = 4 * min
        val local = store.current().activeTimers.single()
        repo.pause(local.id) // act-2 at 4 min, still offline

        // Server applied the START (created entry srv-9) but has not seen the PAUSE yet.
        val snapshot = SnapshotDto(
            serverTimeMs = 4 * min + 500, // server clock 500 ms ahead
            activeTimers = listOf(
                TimerDto(entryId = "srv-9", name = "Lectura", state = "running", accumulatedMs = 0, runningSinceMs = 500, quickActivityId = "qa-read", clientRef = "act-1"),
            ),
            ackedActionIds = listOf("act-1"),
            todayTotalMs = 4 * min,
        )
        val merged = Reconciler.apply(store.current(), snapshot, localNow = 4 * min, channel = SyncChannel.DIRECT)

        assertEquals(listOf("act-2"), merged.pendingActions.map { it.clientActionId })
        assertEquals("srv-9", merged.pendingActions.single().timerId) // remapped from local-act-1
        val t = merged.activeTimers.single()
        assertEquals("srv-9", t.id)
        assertEquals(TimerState.PAUSED, t.state) // optimistic pause survives the snapshot
        assertEquals(4 * min, t.accumulatedMs) // skew-corrected, zero drift
        assertEquals("srv-9", merged.selectedTimerId)
    }

    @Test
    fun reconcileDropsAckedQueueAndAcceptsServerTruth() {
        val s = initial().copy(
            pendingActions = listOf(PendingWearAction("x", WearActionType.START, timerId = "local-x", quickActivityId = "qa-read", clientTsMs = 0)),
        )
        val merged = Reconciler.apply(s, SnapshotDto(serverTimeMs = 10, activeTimers = emptyList(), ackedActionIds = listOf("x")), 10, SyncChannel.PHONE)
        assertTrue(merged.pendingActions.isEmpty())
        assertTrue(merged.activeTimers.isEmpty())
        assertEquals(SyncChannel.PHONE, merged.lastSyncChannel)
    }

    @Test
    fun parsesBareAndWrappedSnapshots() {
        val bare = """{"server_time_ms":1,"active_timers":[{"entry_id":"e1","name":"A","state":"paused","elapsed_ms":5}],"extra":true}"""
        val wrapped = """{"ok":true,"snapshot":$bare}"""
        assertEquals("e1", parseSnapshotEnvelope(bare)!!.activeTimers.single().entryId)
        assertNotNull(parseSnapshotEnvelope(wrapped))
        assertEquals(null, parseSnapshotEnvelope("""{"ok":true}"""))
    }
}
