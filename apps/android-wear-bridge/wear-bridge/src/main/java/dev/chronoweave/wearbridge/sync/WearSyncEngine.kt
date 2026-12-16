package dev.chronoweave.wearbridge.sync

import dev.chronoweave.wearbridge.protocol.PomodoroSummary
import dev.chronoweave.wearbridge.protocol.RequestSync
import dev.chronoweave.wearbridge.protocol.WearAction
import dev.chronoweave.wearbridge.protocol.WearActionType
import dev.chronoweave.wearbridge.protocol.WearProtocolException
import dev.chronoweave.wearbridge.protocol.WearSnapshot

/** Pushes encoded snapshot bytes to the watch. Throws on failure. */
fun interface SnapshotPublisher {
    fun publish(snapshotBytes: ByteArray, urgent: Boolean)
}

/** Arranges for [WearSyncEngine.flushPending] to run again once the network is back. */
fun interface RetryScheduler {
    fun scheduleFlush()
}

fun interface BridgeLogger {
    fun log(message: String, error: Throwable?)

    companion object {
        val NONE = BridgeLogger { _, _ -> }
    }
}

enum class ActionOutcome {
    /** Delivered to tracker-server (now or together with older queued actions). */
    FORWARDED,

    /** Durably queued on the phone; will be retried with the same `client_action_id`. */
    QUEUED,

    /** Already accepted earlier; not forwarded again (the snapshot ack was re-sent). */
    DUPLICATE,

    /** Payload failed protocol validation; dropped. */
    REJECTED_INVALID,

    /** Server answered with a permanent 4xx (e.g. entry already stopped); dropped. */
    REJECTED_BY_SERVER,

    /**
     * The server predates this action (e.g. `bookmark` on an older `tracker-server`): dropped and acked like any
     * permanent rejection, so the watch never resends it and the queue behind it keeps flowing.
     */
    REJECTED_UNSUPPORTED,
}

enum class BlockReason { NO_CREDENTIALS, NETWORK, AUTH, SERVER }

data class FlushResult(
    val delivered: Int,
    val rejectedIds: List<String>,
    val remaining: Int,
    val blockedBy: BlockReason?,
    /** Snapshot JSON returned by the last successful `POST /wear/action`, if any. */
    val lastResponseBody: String?,
    /** Subset of [rejectedIds] the server refused because it does not know the action (an older server). */
    val unsupportedIds: List<String> = emptyList(),
) {
    val changedServerState: Boolean get() = delivered > 0 || rejectedIds.isNotEmpty()
}

/**
 * Platform-independent core of the bridge: dedup -> queue -> forward in order -> publish the
 * freshest snapshot (or the cached one marked `stale`) back to the watch.
 *
 * All entry points are serialised on this instance; keep exactly one per process
 * (see `WearBridgeManager.engine`).
 */
class WearSyncEngine(
    private val credentialsProvider: () -> PhoneSyncCredentials?,
    private val apiFactory: (PhoneSyncCredentials) -> TrackerApi,
    val queue: PendingActionQueue,
    val dedup: ActionDeduplicator,
    private val cache: SnapshotCache,
    private val publisher: SnapshotPublisher,
    private val scheduler: RetryScheduler,
    private val clock: Clock = Clock.SYSTEM,
    private val logger: BridgeLogger = BridgeLogger.NONE,
    private val ackWindow: Int = 8,
) {
    /** Set once the server answered `GET /api/v1/pomodoro` with 404/405: never asked again in this process. */
    @Volatile
    private var pomodoroUnsupported = false

    /** Handles a `/chronoweave/action` message from the watch. */
    @Synchronized
    fun handleActionMessage(payload: ByteArray): ActionOutcome {
        val action = try {
            WearAction.decode(payload)
        } catch (e: WearProtocolException) {
            logger.log("dropping invalid action: ${e.message}", null)
            return ActionOutcome.REJECTED_INVALID
        }
        val id = action.clientActionId

        if (dedup.isDuplicate(id)) {
            // The watch retried because it has not seen our ack yet: re-send state, don't re-forward.
            logger.log("duplicate action $id, re-acking", null)
            val flush = flushLocked()
            publishAfterFlush(flush, urgent = true)
            return ActionOutcome.DUPLICATE
        }

        queue.enqueue(action)
        dedup.markAccepted(id) // durably accepted: forwarded or queued from here on

        val flush = flushLocked()
        publishAfterFlush(flush, urgent = true)

        return when {
            flush.unsupportedIds.contains(id) -> ActionOutcome.REJECTED_UNSUPPORTED
            flush.rejectedIds.contains(id) -> ActionOutcome.REJECTED_BY_SERVER
            queue.snapshot().any { it.clientActionId == id } -> ActionOutcome.QUEUED
            else -> ActionOutcome.FORWARDED
        }
    }

    /** Handles a `/chronoweave/request_sync` message from the watch. */
    @Synchronized
    fun handleRequestSync(payload: ByteArray?) {
        val request = try {
            RequestSync.decode(payload)
        } catch (e: WearProtocolException) {
            RequestSync() // a malformed body still means "please sync"
        }
        logger.log("request_sync reason=${request.reason}", null)
        publishAfterFlush(flushLocked(), urgent = true)
    }

    /** Retries queued actions (WorkManager / app foreground / new credentials). */
    @Synchronized
    fun flushPending(): FlushResult {
        val flush = flushLocked()
        if (flush.changedServerState) publishAfterFlush(flush, urgent = false)
        return flush
    }

    /**
     * Publishes a snapshot the phone app already has (e.g. after a local start in the Tauri UI).
     * Returns the encoded size in bytes. Throws if the JSON is invalid or publishing fails.
     */
    @Synchronized
    fun pushSnapshot(snapshotJson: String, urgent: Boolean = true): Int {
        val snapshot = WearSnapshot.decode(snapshotJson)
        cache.put(String(stripPhoneStamps(snapshot).encodeRaw(), Charsets.UTF_8))
        return publishStamped(snapshot, stale = false, urgent = urgent)
    }

    @Synchronized
    fun pendingCount(): Int = queue.size()

    // -----------------------------------------------------------------------------------------

    private fun flushLocked(): FlushResult {
        val creds = credentialsProvider()
            ?: return FlushResult(0, emptyList(), queue.size(), BlockReason.NO_CREDENTIALS, null)
        if (queue.size() == 0) return FlushResult(0, emptyList(), 0, null, null)

        val api = apiFactory(creds)
        var delivered = 0
        val rejected = ArrayList<String>()
        val unsupported = ArrayList<String>()
        var lastBody: String? = null
        var blocked: BlockReason? = null

        while (true) {
            val next = queue.peek() ?: break
            val result = api.postAction(next)
            when {
                result is ApiResult.Success -> {
                    queue.remove(next.clientActionId)
                    delivered++
                    lastBody = result.body.takeIf { it.isNotBlank() }
                }
                result.isRetryable -> {
                    blocked = when {
                        result.isAuthError -> BlockReason.AUTH
                        result is ApiResult.NetworkError -> BlockReason.NETWORK
                        else -> BlockReason.SERVER
                    }
                    break
                }
                else -> {
                    // Permanent rejection: retrying the same request can never succeed.
                    val code = (result as ApiResult.HttpError).code
                    if (next.action == WearActionType.BOOKMARK && result.isUnsupportedAction) {
                        // Older server: «bookmark» is unknown there. Drop it (never retried) and keep flushing.
                        logger.log("server does not support ${next.action.wire} (${next.clientActionId}, HTTP $code); dropping", null)
                        unsupported.add(next.clientActionId)
                    } else {
                        logger.log("server rejected ${next.clientActionId} with HTTP $code; dropping", null)
                    }
                    queue.remove(next.clientActionId)
                    rejected.add(next.clientActionId)
                }
            }
        }

        if (blocked == BlockReason.NETWORK || blocked == BlockReason.SERVER) scheduler.scheduleFlush()
        return FlushResult(delivered, rejected, queue.size(), blocked, lastBody, unsupported)
    }

    /** Publishes the freshest state we can get; never throws (watch link may be down). */
    private fun publishAfterFlush(flush: FlushResult, urgent: Boolean) {
        val fresh: WearSnapshot? = if (flush.blockedBy == null) freshSnapshot(flush.lastResponseBody) else null
        if (fresh == null && flush.blockedBy == BlockReason.NO_CREDENTIALS && cache.get() == null) {
            // Phone not signed in and nothing ever cached: a synthesized blank snapshot would wipe the watch's valid
            // timers / favorites / goals (seen on a Galaxy Watch 6 Classic). Stay silent; a directly paired watch
            // falls back to its own HTTP sync and the phone re-publishes once credentials are saved.
            logger.log("no credentials and no cached snapshot: not publishing a blank snapshot", null)
            return
        }
        val base = fresh ?: cachedSnapshot()
        try {
            publishStamped(base, stale = fresh == null, urgent = urgent)
        } catch (e: Exception) {
            logger.log("snapshot publish failed", e)
        }
    }

    private fun freshSnapshot(actionResponseBody: String?): WearSnapshot? {
        actionResponseBody?.let { body -> parseAndCache(body)?.let { return it } }
        val creds = credentialsProvider() ?: return null
        return when (val r = apiFactory(creds).fetchSnapshot()) {
            is ApiResult.Success -> parseAndCache(r.body)
            else -> {
                if (r.isRetryable && !r.isAuthError && queue.size() > 0) scheduler.scheduleFlush()
                null
            }
        }
    }

    private fun parseAndCache(json: String): WearSnapshot? = try {
        val s = withPomodoro(stripPhoneStamps(WearSnapshot.decode(json)))
        cache.put(String(s.encodeRaw(), Charsets.UTF_8))
        s
    } catch (e: WearProtocolException) {
        logger.log("server snapshot unparseable: ${e.message}", null)
        null
    }

    /**
     * Servers that already embed `pomodoro` in the wear snapshot need nothing else. A snapshot carrying
     * `accent_dark_hex` comes from a server that always inlines `pomodoro` whenever a session exists, so its absence
     * there simply means "no session" and no extra request is made. Only older servers get one extra
     * `GET /api/v1/pomodoro` riding along with a sync the watch or phone asked for (never on a timer); a 404/405
     * marks the server as pre-Pomodoro for the rest of this process so they cost zero extra requests afterwards.
     */
    private fun withPomodoro(s: WearSnapshot): WearSnapshot {
        if (s.pomodoro != null || pomodoroUnsupported || inlinesPomodoro(s)) return s
        val creds = credentialsProvider() ?: return s
        return when (val r = apiFactory(creds).fetchPomodoro()) {
            null -> s
            is ApiResult.Success -> s.copy(pomodoro = PomodoroSummary.fromSessionResponse(r.body))
            is ApiResult.HttpError -> {
                if (r.code == 404 || r.code == 405 || r.code == 501) pomodoroUnsupported = true
                s
            }
            is ApiResult.NetworkError -> s
        }
    }

    /** v6+ server snapshots always resolve `accent_dark_hex` and embed `pomodoro` whenever a session exists. */
    private fun inlinesPomodoro(s: WearSnapshot): Boolean = s.accentDarkHex != null

    private fun cachedSnapshot(): WearSnapshot {
        val raw = cache.get() ?: SnapshotCache.emptySnapshotJson(clock.nowMs())
        return try {
            WearSnapshot.decode(raw)
        } catch (e: WearProtocolException) {
            cache.clear()
            WearSnapshot.decode(SnapshotCache.emptySnapshotJson(clock.nowMs()))
        }
    }

    private fun publishStamped(base: WearSnapshot, stale: Boolean, urgent: Boolean): Int {
        val bytes = base.copy(
            ackedActionIds = dedup.recentIds(ackWindow),
            pendingPhoneActions = queue.size(),
            stale = stale,
        ).encodeBounded()
        publisher.publish(bytes, urgent)
        return bytes.size
    }

    private fun stripPhoneStamps(s: WearSnapshot): WearSnapshot =
        s.copy(ackedActionIds = emptyList(), pendingPhoneActions = 0, stale = false, truncated = false)
}
