package dev.chronoweave.wearbridge.sync

import dev.chronoweave.wearbridge.protocol.WearSnapshot
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** The bridge enriches snapshots with `GET /api/v1/pomodoro` only when needed, and never retries a 404 server. */
class PomodoroBridgeTest {

    private class Api(val pomodoroCode: Int, val embedded: Boolean = false, val v6: Boolean = false) : TrackerApi {
        var pomodoroFetches = 0
        override fun postAction(action: dev.chronoweave.wearbridge.protocol.WearAction) = ApiResult.HttpError(500, "")
        override fun fetchSnapshot(): ApiResult = ApiResult.Success(
            200,
            """{"server_time_ms":1000,"today_total_ms":0,"active_timers":[]""" +
                (if (embedded) ""","pomodoro":{"phase":"idle","focus_seconds":1500,"remaining_seconds":0}""" else "") +
                (if (v6) ""","accent_dark_hex":"#A7D0B3"""" else "") + "}",
        )
        override fun fetchPomodoro(): ApiResult {
            pomodoroFetches++
            return if (pomodoroCode == 200) {
                ApiResult.Success(200, """{"session":{"phase":"long_break","cycle_index":1,"focus_seconds":3000,"short_seconds":600,"long_seconds":1200,"due_at":"1970-01-01T00:20:01Z"}}""")
            } else {
                ApiResult.HttpError(pomodoroCode, "")
            }
        }
    }

    private fun engine(api: Api, published: MutableList<WearSnapshot>): WearSyncEngine {
        val store = InMemoryKeyValueStore()
        return WearSyncEngine(
            credentialsProvider = { PhoneSyncCredentials("https://t.example", "tok") },
            apiFactory = { api },
            queue = PendingActionQueue(store),
            dedup = ActionDeduplicator(store),
            cache = SnapshotCache(store),
            publisher = SnapshotPublisher { bytes, _ -> published += WearSnapshot.decode(bytes) },
            scheduler = RetryScheduler { },
            clock = Clock { 1_000L },
        )
    }

    @Test
    fun pomodoro_session_is_merged_into_the_pushed_snapshot() {
        val api = Api(200)
        val published = mutableListOf<WearSnapshot>()
        engine(api, published).handleRequestSync(null)
        val p = published.single().pomodoro!!
        assertEquals("long_break", p.phase)
        assertEquals(3000L, p.focusSeconds)
        assertEquals(1_201_000L, p.dueAtMs)
    }

    @Test
    fun older_server_404_is_remembered_and_costs_one_request() {
        val api = Api(404)
        val published = mutableListOf<WearSnapshot>()
        val e = engine(api, published)
        e.handleRequestSync(null)
        e.handleRequestSync(null)
        assertEquals(1, api.pomodoroFetches)
        assertEquals(2, published.size)
        assertNull(published.last().pomodoro)
    }

    @Test
    fun embedded_pomodoro_skips_the_extra_request() {
        val api = Api(200, embedded = true)
        val published = mutableListOf<WearSnapshot>()
        engine(api, published).handleRequestSync(null)
        assertEquals(0, api.pomodoroFetches)
        assertEquals("idle", published.single().pomodoro!!.phase)
    }

    @Test
    fun v6_server_without_a_session_never_costs_an_extra_get() {
        // accent_dark_hex marks a server that inlines `pomodoro` whenever a session exists: absent = no session.
        val api = Api(200, v6 = true)
        val published = mutableListOf<WearSnapshot>()
        val e = engine(api, published)
        e.handleRequestSync(null)
        e.handleRequestSync(null)
        assertEquals(0, api.pomodoroFetches)
        assertEquals(2, published.size)
        assertNull(published.last().pomodoro)
        assertEquals("#A7D0B3", published.last().accentDarkHex)
    }
}
