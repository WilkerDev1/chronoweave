package dev.chronoweave.wear.sync

import dev.chronoweave.wear.data.PomodoroEngine
import dev.chronoweave.wear.data.PomodoroEvent
import dev.chronoweave.wear.data.PomodoroPhase
import dev.chronoweave.wear.data.PomodoroPreset
import dev.chronoweave.wear.data.TimerRepository
import dev.chronoweave.wear.data.WearPomodoro
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.data.WearStateStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.util.UUID

/** The `/api/v1/pomodoro` endpoints the watch calls over direct HTTP. */
interface PomodoroApi {
    fun getPomodoro(baseUrl: String, token: String): DirectSyncClient.Result
    fun postPomodoro(baseUrl: String, token: String, path: String, body: String, idempotencyKey: String? = null): DirectSyncClient.Result
}

/**
 * Pomodoro companion on the wrist.
 *
 * - **Server mode** (paired over direct HTTP, server answers `/api/v1/pomodoro`): start / break / skip are server
 *   calls and the session is mirrored; the focus block is the server-created timer, so the normal snapshot sync
 *   brings it to the deck.
 * - **Local fallback** (server 404, phone-only pairing, or offline): the focus block is a normal START queued like
 *   any other action, and the watch runs [PomodoroEngine] itself — remaining time always comes from the linked
 *   timer's segments.
 *
 * Phase ends are observed, never polled: on the visible 1 s tick, on app open, and by one one-shot alarm at the due
 * instant ([PomodoroAlarm]). Each completion fires [onSignal] exactly once.
 */
class PomodoroController(
    private val store: WearStateStore,
    private val repo: TimerRepository,
    private val api: PomodoroApi?,
    private val syncNow: suspend () -> Unit,
    private val onSignal: (PomodoroEvent) -> Unit,
    private val onStateChanged: (WearState) -> Unit,
    private val clock: () -> Long = System::currentTimeMillis,
    private val newBlockId: () -> String = { "w-" + UUID.randomUUID().toString().replace("-", "").take(24) },
    /** Refreshes the access token after a `401` (given the rejected one); null when the session is gone. */
    private val refreshToken: suspend (staleToken: String) -> String? = { null },
    /** Localized title of the unfiltered local fallback timer ("Tiempo libre" / "Free timer"). */
    private val freeTimerTitle: () -> String = { "Tiempo libre" },
) {
    enum class StartResult { SERVER, LOCAL, NO_ACTIVITY }

    /** A `/pomodoro/start` whose outcome is unknown (network error): the same intent re-sends the same block id. */
    private data class UnconfirmedStart(val blockId: String, val activityId: String?, val preset: PomodoroPreset, val atMs: Long) {
        fun matches(activityId: String?, preset: PomodoroPreset, now: Long) =
            this.activityId == activityId && this.preset == preset && now - atMs in 0..UNCONFIRMED_START_TTL_MS
    }

    private val mutex = Mutex()
    @Volatile private var unconfirmedStart: UnconfirmedStart? = null
    @Volatile private var lastSignalKey: String? = null

    private fun serverUsable(s: WearState) = api != null && s.isPaired && s.pomodoroServer != false

    /**
     * Starts a focus block logged to favorite [activityId], or an unfiltered block (no favorite, no project) when it is
     * null: the server request then omits `quick_activity_id`, and the local fallback starts a free timer.
     */
    suspend fun start(activityId: String?, preset: PomodoroPreset): StartResult = mutex.withLock {
        val s = store.current()
        if (activityId != null && s.quickActivities.none { it.id == activityId }) return@withLock StartResult.NO_ACTIVITY
        if (serverUsable(s)) {
            // A start whose response was lost keeps its block id: the server treats the retry as the same block.
            val blockId = unconfirmedStart?.takeIf { it.matches(activityId, preset, clock()) }?.blockId ?: newBlockId()
            val body = WireJson.encodeToString(
                PomodoroStartRequestDto.serializer(),
                PomodoroStartRequestDto(blockId, preset.focusMs / 1000, preset.shortMs / 1000, preset.longMs / 1000, activityId),
            )
            var r = authed { base, token -> postPomodoro(base, token, WearProtocol.HTTP_POMODORO_START, body, blockId) }
            if (r is DirectSyncClient.Result.NetworkError) {
                // Transient: one immediate idempotent retry with the very same block id (never a second block).
                r = authed { base, token -> postPomodoro(base, token, WearProtocol.HTTP_POMODORO_START, body, blockId) }
            }
            unconfirmedStart = if (r is DirectSyncClient.Result.NetworkError) UnconfirmedStart(blockId, activityId, preset, clock()) else null
            val adopted = when {
                r is DirectSyncClient.Result.Ok -> parsePomodoroState(r.body)
                // 409: the account already runs a block (another device, or our own lost start): adopt it.
                r is DirectSyncClient.Result.HttpError && r.code == 409 -> parsePomodoroConflict(r.body)
                else -> null
            }
            val session = adopted?.toModel(0L, clock(), activityId)
            if (session != null) {
                val next = store.update { it.copy(pomodoro = session, pomodoroServer = true) }
                onStateChanged(next)
                syncNow() // brings the server-created focus timer onto the deck
                adoptActivityFromLinkedTimer()
                return@withLock StartResult.SERVER
            }
            if (r.isUnsupported()) store.update { it.copy(pomodoroServer = false) }
            // Network / 5xx / auth: fall back to the local countdown; the START itself is queued and synced later.
        }
        startLocal(activityId, preset)
    }

    /** An adopted session may log to another favorite: take it from the linked server timer once it is on the deck. */
    private suspend fun adoptActivityFromLinkedTimer() {
        val s = store.current()
        val p = s.pomodoro ?: return
        val qa = PomodoroEngine.linkedTimer(p, s.activeTimers)?.quickActivityId ?: return
        if (qa != p.activityId) store.update { st -> st.copy(pomodoro = st.pomodoro?.copy(activityId = qa)) }
    }

    /**
     * One server call with the current credentials; a `401` refreshes the access token once (shared with
     * [SyncEngine.refreshAccessToken]) and repeats the call. Runs on `Dispatchers.IO`.
     */
    private suspend fun authed(call: PomodoroApi.(base: String, token: String) -> DirectSyncClient.Result): DirectSyncClient.Result =
        withContext(Dispatchers.IO) {
            val s = store.current()
            val token = s.accessToken ?: return@withContext DirectSyncClient.Result.HttpError(401, "")
            val first = api!!.call(s.serverUrl, token)
            if (first !is DirectSyncClient.Result.HttpError || first.code != 401) return@withContext first
            val fresh = refreshToken(token) ?: return@withContext first
            api.call(store.current().serverUrl, fresh)
        }

    private suspend fun startLocal(activityId: String?, preset: PomodoroPreset): StartResult {
        val m = (if (activityId == null) repo.startFree(freeTimerTitle(), preset.focusMs) else repo.start(activityId, preset.focusMs))
            ?: return StartResult.NO_ACTIVITY
        val timerId = m.selectedTimerId ?: return StartResult.NO_ACTIVITY
        val now = clock()
        val base = m.timers.firstOrNull { it.id == timerId }?.currentElapsedMs(now) ?: 0L
        val next = store.update { it.copy(pomodoro = PomodoroEngine.startLocal(it.pomodoro, preset, timerId, activityId, now, base)) }
        onStateChanged(next)
        return StartResult.LOCAL
    }

    suspend fun startBreak() = transition(WearProtocol.HTTP_POMODORO_BREAK) { PomodoroEngine.startBreak(it, clock()) }

    suspend fun skipBreak() = transition(WearProtocol.HTTP_POMODORO_SKIP) { PomodoroEngine.skip(it) }

    /** Back to block 1 (logged focus blocks are kept). */
    suspend fun reset() = transition(WearProtocol.HTTP_POMODORO_RESET) { PomodoroEngine.reset(it) }

    private suspend fun transition(path: String, local: (WearPomodoro) -> WearPomodoro) = mutex.withLock {
        val s = store.current()
        val p = s.pomodoro ?: return@withLock
        if (!p.local && serverUsable(s)) {
            val r = authed { base, token -> postPomodoro(base, token, path, "{}") }
            if (r is DirectSyncClient.Result.Ok) {
                val session = parsePomodoroState(r.body)?.toModel(0L, clock(), p.activityId)
                val next = store.update { it.copy(pomodoro = session ?: local(p)) }
                onStateChanged(next)
                return@withLock
            }
            if (r.isUnsupported()) store.update { it.copy(pomodoroServer = false) }
        }
        // Local session, older server, or offline: apply the same transition on the wrist.
        val next = store.update { st -> st.copy(pomodoro = st.pomodoro?.let(local)) }
        onStateChanged(next)
    }

    /** Pause / Resume the focus block = toggle its linked normal timer (the server mirrors it). */
    suspend fun togglePause() {
        val s = store.current()
        val p = s.pomodoro ?: return
        val t = PomodoroEngine.linkedTimer(p, s.activeTimers) ?: return
        repo.toggle(t.id)
    }

    /** Stop: during focus stops the linked timer early (the block is not counted); during a break skips it. */
    suspend fun stop() {
        val s = store.current()
        val p = s.pomodoro ?: return
        if (p.phase == PomodoroPhase.FOCUS) {
            PomodoroEngine.linkedTimer(p, s.activeTimers)?.let { repo.stop(it.id) }
            val next = store.update { st -> st.copy(pomodoro = st.pomodoro?.let(PomodoroEngine::cancelFocus)) }
            onStateChanged(next)
        } else {
            skipBreak()
        }
    }

    /** One `GET /api/v1/pomodoro` (screen open, or after a completion). A 404 marks the server as pre-Pomodoro. */
    suspend fun refresh() = mutex.withLock {
        val s = store.current()
        if (!serverUsable(s)) return@withLock
        if (s.pomodoro?.local == true && s.pomodoro.isActive) return@withLock // never clobber a running local block
        val r = authed { base, token -> getPomodoro(base, token) }
        val next = when {
            r is DirectSyncClient.Result.Ok -> {
                val session = parsePomodoroState(r.body)?.toModel(0L, clock(), s.pomodoro?.activityId)
                store.update { it.copy(pomodoro = session ?: it.pomodoro?.takeIf { p -> p.local }, pomodoroServer = true) }
            }
            r.isUnsupported() -> store.update { it.copy(pomodoroServer = false) }
            else -> return@withLock
        }
        onStateChanged(next)
    }

    /**
     * Advances the session if a phase ended. Local focus completion trims the overrun and stops the linked timer so
     * the log holds exactly the focus length; server sessions are re-read (the server stops the entry at `due_at`).
     */
    suspend fun checkDue(): PomodoroEvent? {
        var serverFollowUp = false
        val event = mutex.withLock {
            val s = store.current()
            val p = s.pomodoro ?: return@withLock null
            val step = PomodoroEngine.evaluate(p, s.activeTimers, clock())
            val event = step.event ?: return@withLock null
            if (p.local) {
                step.stopTimerId?.let { id ->
                    if (step.overrunMs >= 1_000L) repo.adjust(id, -step.overrunMs)
                    repo.stop(id)
                }
            } else {
                serverFollowUp = true
            }
            val next = store.update { it.copy(pomodoro = step.pomodoro) }
            onStateChanged(next)
            val key = "${p.blockId}|${p.phase}|${p.cycleIndex}|$event"
            if (event != PomodoroEvent.FOCUS_CANCELLED && key != lastSignalKey) {
                lastSignalKey = key
                onSignal(event)
            }
            event
        }
        if (serverFollowUp) {
            refresh()
            syncNow()
        }
        return event
    }

    private fun DirectSyncClient.Result.isUnsupported() =
        this is DirectSyncClient.Result.HttpError && (code == 404 || code == 405 || code == 501)

    companion object {
        /** How long a lost start's block id is reused for the same activity + preset. */
        const val UNCONFIRMED_START_TTL_MS = 10L * 60_000L
    }
}
