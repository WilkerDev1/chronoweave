package dev.chronoweave.wear.sync

import dev.chronoweave.wear.data.PendingWearAction
import dev.chronoweave.wear.data.SyncChannel
import dev.chronoweave.wear.data.WearActionType
import dev.chronoweave.wear.data.WearCaps
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.data.WearStateStore
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

/** Scheduling hooks so the engine stays free of WorkManager/Android types (and unit-testable). */
interface SyncScheduler {
    /** Rare catch-up job, only while the queue is non-empty (network-constrained, exponential backoff). */
    fun scheduleCatchUp()
    fun cancelCatchUp()
}

enum class SyncOutcome { SYNCED_PHONE, SYNCED_DIRECT, OFFLINE, NOT_PAIRED, SKIPPED }

/** One-shot, user-facing sync events (the UI shows a short localized banner; never a haptic). */
enum class SyncNotice {
    /** The server or phone bridge predates «Marca este momento»: the bookmark was dropped, the queue moved on. */
    BOOKMARK_UNSUPPORTED,
    /** A current server refused this bookmark for good (timer paused / stopped at the tap, unknown entry). */
    BOOKMARK_REJECTED,
    /** The entry changed elsewhere since the user saw it: nothing was overwritten (a text is kept as a draft). */
    EDIT_CONFLICT,
    /** The entry's task belongs to another project, so its project cannot change on its own. */
    EDIT_TASK_CONFLICT,
    /** Refused for good; a title or note is kept as a draft to correct. */
    EDIT_REJECTED,
}

/**
 * Dual sync engine. Battery discipline:
 * - never loops or polls; runs only on app open / manual sync, ~1.5 s after a local action (debounced),
 *   on a Data Layer push from the phone, or from the WorkManager catch-up while actions are queued;
 * - prefers the paired phone over Bluetooth (one tiny message) and falls back to direct HTTP;
 * - STOP actions are held for the Undo window so Undo costs zero network.
 */
class SyncEngine(
    private val scope: CoroutineScope,
    private val store: WearStateStore,
    private val bridge: WearableDataLayerBridge?,
    private val direct: WearServerApi,
    private val scheduler: SyncScheduler,
    private val onStateChanged: (WearState) -> Unit,
    private val clock: () -> Long = System::currentTimeMillis,
) {
    private val mutex = Mutex()
    /** Serializes refresh-token rotation between the sync loop and [PomodoroController] (a reused refresh token is revoked). */
    private val refreshMutex = Mutex()
    private var debounceJob: Job? = null

    private val _notices = MutableSharedFlow<SyncNotice>(extraBufferCapacity = 4)
    /** Bookmark incompatibility / rejection events, emitted once per dropped action. */
    val notices: SharedFlow<SyncNotice> = _notices.asSharedFlow()

    /**
     * Until this instant a directly paired watch skips the phone relay: the phone just served a `stale` snapshot
     * (offline, or not signed in), so asking it again would only return the same cached / blank copy.
     */
    @Volatile private var phoneDegradedUntil = 0L

    /** Debounced flush after a local action. Coalesces bursts (e.g. pause+resume) into one round-trip. */
    fun scheduleFlush(action: PendingWearAction? = null) {
        val delayMs = if (action?.type == WearActionType.STOP) UNDO_WINDOW_MS + 200 else ACTION_DEBOUNCE_MS
        debounceJob?.cancel()
        debounceJob = scope.launch {
            delay(delayMs)
            syncNow(force = true)
        }
        scheduler.scheduleCatchUp() // survives process death; cancelled as soon as the queue drains
    }

    /** App open: sync unless we synced very recently and nothing is queued. */
    fun syncOnOpen() {
        scope.launch {
            val s = store.current()
            val fresh = clock() - s.lastSyncEpochMs < OPEN_THROTTLE_MS
            if (s.pendingActions.isEmpty() && fresh) return@launch
            syncNow(force = false)
        }
    }

    suspend fun syncNow(force: Boolean = true): SyncOutcome = mutex.withLock {
        val outcome = withContext(Dispatchers.IO) { runSync() }
        val after = store.current()
        updateCatchUp(after)
        onStateChanged(after)
        outcome
    }

    /**
     * Catch-up only helps actions the watch itself can still deliver. Phone-acked actions are owned by the
     * phone's durable queue; without a direct server pairing the watch just waits for the phone's push.
     */
    private fun updateCatchUp(state: WearState) {
        // An edit no known transport understands stays on the watch: polling for it would only cost battery.
        val needed = state.pendingActions.any { !it.phoneAcked && (!it.type.isEdit || state.canEditEntries || state.isPaired) } || (state.isPaired && state.pendingActions.isNotEmpty())
        if (needed) scheduler.scheduleCatchUp() else scheduler.cancelCatchUp()
    }

    private suspend fun runSync(): SyncOutcome {
        val now = clock()
        // Never send what the phone or server would refuse without an ack (it would be retried forever).
        val invalid = store.current().pendingActions
            .filter { a -> a.toRequest(offline = true).validationError().let { it != null && it != "if_revision" } }
            .map { it.clientActionId }.toSet()
        if (invalid.isNotEmpty()) store.update { s -> s.refusing(invalid, ERR_REJECTED) }
        // A phone bridge that predates «bookmark» drops it without an ack: give up after a few spaced resends
        // instead of resending it forever (no fake success: the user is told it is not supported).
        val stuck = unackedPhoneBookmarks(store.current().pendingActions, now)
        if (stuck.isNotEmpty()) {
            store.update { s -> s.copy(pendingActions = s.pendingActions.filterNot { it.clientActionId in stuck }, lastSyncError = ERR_BOOKMARK_UNSUPPORTED) }
            _notices.tryEmit(SyncNotice.BOOKMARK_UNSUPPORTED)
        }
        val state = store.current()
        val flushable = flushablePrefix(state.pendingActions, now)

        // 1) Paired phone over Bluetooth: cheapest radio path — unless it is degraded and we can reach the server.
        val phoneDegraded = state.isPaired && now < phoneDegradedUntil
        val link = bridge?.takeUnless { phoneDegraded }
        val phone = link?.reachablePhoneNodeId()
        if (phone != null) {
            // Phone-acked actions already sit in the phone's durable queue: never resend them over Bluetooth.
            val viaPhone = dispatchable(flushable, state.capsPhone)
            val toSend = viaPhone.filter { !it.phoneAcked && (it.sentAtMs == null || now - it.sentAtMs > PHONE_RESEND_MS) }
            val sentIds = HashSet<String>()
            for (a in toSend) {
                if (link.sendAction(phone, a.toRequest(offline = replaysOffline(a, state.capsPhone, now)))) sentIds += a.clientActionId else break
            }
            if (sentIds.size == toSend.size) {
                link.requestSync(phone, if (sentIds.isEmpty()) "sync" else "action")
                store.update { s ->
                    s.copy(
                        pendingActions = s.pendingActions.map { if (it.clientActionId in sentIds) it.copy(sentAtMs = now, attempts = it.attempts + 1, phoneSends = it.phoneSends + 1) else it },
                        lastSyncChannel = SyncChannel.PHONE,
                        lastSyncError = null,
                    )
                }
                // Phone acks via acked_action_ids on its next snapshot push; if it never arrives the direct path retries.
                if (!state.isPaired) return SyncOutcome.SYNCED_PHONE
                // Edits the phone understands but that still wait for an earlier ack of their entry also stay with it.
                val phoneEdits = state.capsPhone and WearCaps.EDIT != 0
                if (flushable.all { it.clientActionId in sentIds || it.sentAtMs != null || (it.type.isEdit && phoneEdits) }) {
                    return SyncOutcome.SYNCED_PHONE
                }
            }
        }

        // 2) Direct HTTP to tracker-server (Wi-Fi / LTE / BT proxy).
        if (!state.isPaired) {
            store.update { it.copy(lastSyncError = if (phone == null) ERR_NOT_PAIRED else null) }
            return if (phone != null) SyncOutcome.SYNCED_PHONE else SyncOutcome.NOT_PAIRED
        }
        var token = state.accessToken!!
        val base = state.serverUrl
        var gotSnapshot = false
        var refreshed = false

        val attempted = HashSet<String>()

        /** Posts in order whatever this server can take now; null = keep going, else the outcome to return. */
        suspend fun drain(queue: List<PendingWearAction>): SyncOutcome? {
            for (captured in queue) {
                if (captured.clientActionId in attempted) continue
                val live = store.current()
                val current = live.pendingActions.firstOrNull { it.clientActionId == captured.clientActionId } ?: continue
                // Edits are re-read: an earlier ack of this same pass may have moved their base revision.
                val action = if (captured.type.isEdit) current else captured
                if (action !in dispatchable(live.pendingActions.map { if (it.clientActionId == action.clientActionId) action else it }, live.capsDirect)) continue
                attempted += action.clientActionId
                val request = action.toRequest(offline = replaysOffline(action, live.capsDirect, now))
                var result = direct.postAction(base, token, request)
                if (result is DirectSyncClient.Result.HttpError && result.code == 401 && !refreshed) {
                    refreshed = true
                    val newToken = refreshAccessToken(token) ?: return markOffline(ERR_AUTH)
                    token = newToken
                    result = direct.postAction(base, token, request)
                }
                when (result) {
                    is DirectSyncClient.Result.Ok -> {
                        val snap = parseSnapshotEnvelope(result.body)
                        store.update { s ->
                            if (snap != null) {
                                val acked = snap.copy(ackedActionIds = snap.ackedActionIds + action.clientActionId, stale = false)
                                Reconciler.apply(s, acked, clock(), SyncChannel.DIRECT)
                            } else {
                                s.copy(pendingActions = s.pendingActions.filterNot { it.clientActionId == action.clientActionId })
                            }
                        }
                        gotSnapshot = snap != null
                    }
                    is DirectSyncClient.Result.HttpError -> when (result.code) {
                        // Rejected for good (unknown entry, conflicting state): drop it; the snapshot below corrects the UI.
                        // An old server that does not know «bookmark» is reported as such; the queue keeps flowing.
                        400, 404, 409, 410, 422 -> {
                            val notice = bookmarkNotice(action, result.code, result.body) ?: editNotice(action, result.code, result.body)
                            val reason = if (notice == SyncNotice.BOOKMARK_UNSUPPORTED) ERR_BOOKMARK_UNSUPPORTED else ERR_REJECTED
                            store.update { s -> s.refusing(setOf(action.clientActionId), reason) }
                            // The optimistic edit is undone by the next authoritative snapshot.
                            gotSnapshot = false
                            notice?.let { _notices.tryEmit(it) }
                        }
                        401, 403 -> return markOffline(ERR_AUTH)
                        else -> return markOffline("HTTP ${result.code}")
                    }
                    is DirectSyncClient.Result.NetworkError -> return markOffline(ERR_OFFLINE)
                }
            }
            return null
        }

        drain(flushable)?.let { return it }

        if (!gotSnapshot || flushable.isEmpty()) {
            var r = direct.fetchSnapshot(base, token)
            // H3: the GET fallback refreshes once on 401 too, exactly like the action POSTs above.
            if (r is DirectSyncClient.Result.HttpError && r.code == 401 && !refreshed) {
                refreshed = true
                val newToken = refreshAccessToken(token) ?: return markOffline(ERR_AUTH)
                token = newToken
                r = direct.fetchSnapshot(base, token)
            }
            when (r) {
                is DirectSyncClient.Result.Ok -> {
                    val snap = parseSnapshotEnvelope(r.body) ?: return markOffline(ERR_BAD_SNAPSHOT)
                    store.update { Reconciler.apply(it, snap, clock(), SyncChannel.DIRECT) }
                }
                is DirectSyncClient.Result.HttpError -> return markOffline(if (r.code == 401) ERR_AUTH else "HTTP ${r.code}")
                is DirectSyncClient.Result.NetworkError -> return markOffline(ERR_OFFLINE)
            }
            // The first snapshot of a server may have just announced that it takes the edits held above.
            drain(flushablePrefix(store.current().pendingActions, now))?.let { return it }
        }
        return SyncOutcome.SYNCED_DIRECT
    }

    /**
     * Exchanges the refresh token for a new access token after [staleToken] got a 401. If another caller already
     * rotated it meanwhile, the stored (newer) token is returned instead of spending the refresh token twice.
     * Blocking network: call from `Dispatchers.IO`.
     */
    suspend fun refreshAccessToken(staleToken: String): String? = refreshMutex.withLock {
        val s = store.current()
        s.accessToken?.takeIf { it != staleToken }?.let { return@withLock it }
        val rt = s.refreshToken ?: return@withLock null
        val res = direct.refresh(s.serverUrl, rt) ?: return@withLock null
        store.update { it.copy(accessToken = res.accessToken, refreshToken = res.refreshToken ?: it.refreshToken) }
        res.accessToken
    }

    private suspend fun markOffline(reason: String): SyncOutcome {
        store.update { s ->
            s.copy(
                lastSyncError = reason,
                pendingActions = s.pendingActions.map { it.copy(attempts = it.attempts + 1) },
            )
        }
        return SyncOutcome.OFFLINE
    }

    /**
     * Snapshot pushed by the phone over the Data Layer. A `stale` one (phone offline or signed out) never wipes the
     * watch (see [Reconciler.isBlankStale]); when the watch holds its own server credentials it then falls back to
     * one direct HTTP sync instead of trusting the phone's cached copy.
     */
    suspend fun applyRemoteSnapshot(snapshot: SnapshotDto) {
        var fallBackToDirect = false
        var sendNext = false
        mutex.withLock {
            val rejected = snapshot.rejectedActionIds.toHashSet()
            val refused = if (rejected.isEmpty()) emptyList() else store.current().pendingActions.filter { it.clientActionId in rejected }
            val next = store.update { Reconciler.apply(it, snapshot, clock(), SyncChannel.PHONE) }
            if (snapshot.stale) {
                phoneDegradedUntil = clock() + PHONE_DEGRADED_MS
                fallBackToDirect = next.isPaired
            } else {
                phoneDegradedUntil = 0L
                // The ack that just arrived may release an edit that waited for its entry's new revision.
                sendNext = dispatchable(flushablePrefix(next.pendingActions, clock()), next.capsPhone)
                    .any { it.type.isEdit && it.sentAtMs == null && !it.phoneAcked }
            }
            refused.firstNotNullOfOrNull { a ->
                when {
                    a.type == WearActionType.BOOKMARK -> SyncNotice.BOOKMARK_REJECTED
                    a.type.isEdit -> SyncNotice.EDIT_REJECTED
                    else -> null
                }
            }?.let { _notices.tryEmit(it) }
            updateCatchUp(next)
            onStateChanged(next)
        }
        if (sendNext) scope.launch { syncNow(force = true) }
        if (fallBackToDirect) scope.launch { syncNow(force = true) }
    }

    sealed interface PairResult {
        data object Ok : PairResult
        data object InvalidOrExpired : PairResult
        /** [network]: the server could not be reached; else [httpCode] is the server's error status, if any. */
        data class Failed(val network: Boolean, val httpCode: Int? = null) : PairResult
    }

    suspend fun pair(code: String, serverUrl: String): PairResult = withContext(Dispatchers.IO) {
        val base = DirectSyncClient.normalizeBaseUrl(serverUrl)
        try {
            val tokens = direct.exchangePairCode(base, code)
            store.update { s ->
                val clean = if (s.isPaired || DirectSyncClient.normalizeBaseUrl(s.serverUrl) != base) s.signedOut() else s
                clean.copy(serverUrl = base, accessToken = tokens.accessToken, refreshToken = tokens.refreshToken, lastSyncError = null, pomodoroServer = null)
            }
            phoneDegradedUntil = 0L
            syncNow(force = true)
            PairResult.Ok
        } catch (e: DirectSyncClient.PairingException) {
            when (e.kind) {
                DirectSyncClient.PairingException.Kind.INVALID_OR_EXPIRED -> PairResult.InvalidOrExpired
                DirectSyncClient.PairingException.Kind.NETWORK -> PairResult.Failed(network = true)
                DirectSyncClient.PairingException.Kind.SERVER -> PairResult.Failed(network = false, httpCode = e.httpCode)
            }
        }
    }

    /**
     * Pairing pushed by the phone over `/chronoweave/pair_config`: a six-digit code is exchanged at
     * `POST /api/v1/auth/wear-pair/exchange`; a scoped token is stored as-is.
     */
    suspend fun applyPairConfig(config: PairConfigDto): PairResult {
        if (!config.isUsable(clock())) return PairResult.InvalidOrExpired
        if (config.isPairingCode) return pair(config.credential, config.serverUrl)
        val base = DirectSyncClient.normalizeBaseUrl(config.serverUrl)
        store.update { s ->
            val clean = if (s.isPaired || DirectSyncClient.normalizeBaseUrl(s.serverUrl) != base) s.signedOut() else s
            clean.copy(serverUrl = base, accessToken = config.credential, refreshToken = null, lastSyncError = null, pomodoroServer = null)
        }
        phoneDegradedUntil = 0L
        syncNow(force = true)
        return PairResult.Ok
    }

    companion object {
        const val ACTION_DEBOUNCE_MS = 1_500L
        const val UNDO_WINDOW_MS = 5_000L
        const val OPEN_THROTTLE_MS = 30_000L
        const val PHONE_RESEND_MS = 60_000L
        /** How long a directly paired watch bypasses a phone that served a stale snapshot. */
        const val PHONE_DEGRADED_MS = 5L * 60_000L

        const val ERR_OFFLINE = "offline"
        const val ERR_AUTH = "auth"
        const val ERR_NOT_PAIRED = "not_paired"
        const val ERR_REJECTED = "rejected"
        const val ERR_BAD_SNAPSHOT = "bad_snapshot"
        const val ERR_BOOKMARK_UNSUPPORTED = "bookmark_unsupported"

        /** Bluetooth sends of one bookmark, each [PHONE_RESEND_MS] apart, before an un-acking phone counts as too old. */
        const val MAX_PHONE_BOOKMARK_SENDS = 3

        /** Which notice (if any) a permanent HTTP rejection of [action] deserves. */
        fun bookmarkNotice(action: PendingWearAction, code: Int, body: String?): SyncNotice? = when {
            action.type != WearActionType.BOOKMARK -> null
            WearProtocol.isUnsupportedActionRejection(code, body) -> SyncNotice.BOOKMARK_UNSUPPORTED
            else -> SyncNotice.BOOKMARK_REJECTED
        }

        /** Which notice (if any) a permanent HTTP rejection of an edit deserves. */
        fun editNotice(action: PendingWearAction, code: Int, body: String?): SyncNotice? = when {
            !action.type.isEdit -> null
            code == 409 -> SyncNotice.EDIT_CONFLICT
            action.type == WearActionType.ASSIGN && "task" in body.orEmpty().lowercase() -> SyncNotice.EDIT_TASK_CONFLICT
            else -> SyncNotice.EDIT_REJECTED
        }

        /** Drops refused actions from the queue; a refused title or note returns as a draft. Independent ones stay. */
        internal fun WearState.refusing(ids: Set<String>, reason: String): WearState {
            val texts = with(Reconciler) { pendingActions.filter { it.clientActionId in ids }.mapNotNull { it.toRejectedDraft(this@refusing) } }
            return copy(
                pendingActions = pendingActions.filterNot { it.clientActionId in ids },
                drafts = drafts.filterNot { d -> texts.any { it.id == d.id } } + texts,
                lastSyncError = reason,
            )
        }

        /**
         * What a transport with [caps] may take from [queue] now, keeping the user's order inside every entry:
         * - `assign` / `title` / `note` wait for a transport that knows them, without holding anything else back;
         * - a change that must state a revision waits until every earlier gesture on its entry is confirmed (its base
         *   only moves with those acks), and so does whatever follows it on that same entry.
         */
        fun dispatchable(queue: List<PendingWearAction>, caps: Int): List<PendingWearAction> {
            if (queue.none { it.type.isEdit }) return queue
            val editable = caps and WearCaps.EDIT != 0
            val undelivered = HashSet<String>()
            val blocked = HashSet<String>()
            val out = ArrayList<PendingWearAction>(queue.size)
            for (a in queue) {
                if (a.type.isEdit && !editable) continue
                val entry = a.timerId
                if (a.needsRevision && (a.ifRevision == null || entry in undelivered)) entry?.let { blocked += it }
                if (entry == null || entry !in blocked) out += a
                entry?.let { undelivered += it }
            }
            return out
        }

        /** A retained gesture asks the server to keep its original time instead of the reception time. */
        fun replaysOffline(action: PendingWearAction, caps: Int, now: Long): Boolean {
            val age = now - action.clientTsMs
            return caps and WearCaps.OFFLINE_REPLAY != 0 && age > WearProtocol.OFFLINE_MARK_AGE_MS && age < WearProtocol.MAX_OFFLINE_AGE_MS
        }

        /**
         * Bookmarks the phone received [MAX_PHONE_BOOKMARK_SENDS] times without ever acking (a current bridge acks
         * every accepted action within seconds; an older one fails to decode `"bookmark"` and stays silent), with the
         * last resend window elapsed. These are dropped rather than resent forever.
         */
        fun unackedPhoneBookmarks(queue: List<PendingWearAction>, now: Long): Set<String> = queue
            .filter {
                it.type == WearActionType.BOOKMARK && !it.phoneAcked && it.sentAtMs != null &&
                    it.phoneSends >= MAX_PHONE_BOOKMARK_SENDS && now - it.sentAtMs > PHONE_RESEND_MS
            }
            .mapTo(HashSet()) { it.clientActionId }

        /**
         * Actions that may leave the watch now: everything up to (not including) the first STOP still inside
         * its Undo window. Order is preserved so the server sees exactly the user's sequence.
         */
        fun flushablePrefix(queue: List<PendingWearAction>, now: Long, undoWindowMs: Long = UNDO_WINDOW_MS): List<PendingWearAction> {
            val held = queue.indexOfFirst { it.type == WearActionType.STOP && now - it.clientTsMs < undoWindowMs }
            return if (held < 0) queue else queue.subList(0, held)
        }
    }
}
