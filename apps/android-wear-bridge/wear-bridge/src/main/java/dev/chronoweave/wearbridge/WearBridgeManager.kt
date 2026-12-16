package dev.chronoweave.wearbridge

import android.content.Context
import com.google.android.gms.tasks.Task
import com.google.android.gms.tasks.TaskCompletionSource
import com.google.android.gms.tasks.Tasks
import com.google.android.gms.wearable.CapabilityClient
import com.google.android.gms.wearable.Wearable
import dev.chronoweave.wearbridge.android.DataLayerSnapshotPublisher
import dev.chronoweave.wearbridge.android.SecureCredentialStore
import dev.chronoweave.wearbridge.android.SharedPreferencesKeyValueStore
import dev.chronoweave.wearbridge.android.WorkManagerRetryScheduler
import dev.chronoweave.wearbridge.android.androidLogger
import dev.chronoweave.wearbridge.protocol.PairConfig
import dev.chronoweave.wearbridge.protocol.PairCredentialKind
import dev.chronoweave.wearbridge.protocol.WearSyncProtocol
import dev.chronoweave.wearbridge.sync.ActionDeduplicator
import dev.chronoweave.wearbridge.sync.FlushResult
import dev.chronoweave.wearbridge.sync.HttpTrackerApiClient
import dev.chronoweave.wearbridge.sync.PendingActionQueue
import dev.chronoweave.wearbridge.sync.PhoneEntryAliases
import dev.chronoweave.wearbridge.sync.RejectionLog
import dev.chronoweave.wearbridge.sync.ServerUrlPolicy
import dev.chronoweave.wearbridge.sync.SnapshotCache
import dev.chronoweave.wearbridge.sync.WearSyncEngine
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** A paired watch as reported by the Data Layer. */
data class WatchNode(
    val id: String,
    /** e.g. "Galaxy Watch6 Classic (A1B2)". */
    val displayName: String,
    /** Directly connected over Bluetooth (not relayed through the cloud). */
    val isNearby: Boolean,
    /** The ChronoWeave Wear OS app is installed and advertising its capability. */
    val hasChronoWeaveApp: Boolean,
) {
    fun toJson(): JSONObject = JSONObject()
        .put("id", id)
        .put("display_name", displayName)
        .put("is_nearby", isNearby)
        .put("has_app", hasChronoWeaveApp)
}

class NoWatchConnectedException : IllegalStateException("no Wear OS watch is connected")

/**
 * Entry point for the phone app (Tauri 2 Android plugin or plain Kotlin `MainActivity`).
 *
 * Every Data Layer / network call returns a Play Services [Task] completed on a background
 * thread, so it is safe to call these from the main thread and attach `addOnCompleteListener`.
 */
object WearBridgeManager {

    private val executor: ExecutorService = Executors.newSingleThreadExecutor { r ->
        Thread(r, "chronoweave-wear-bridge").apply { isDaemon = true }
    }

    @Volatile
    private var engineInstance: WearSyncEngine? = null

    @Volatile
    private var credentialStore: SecureCredentialStore? = null

    /** Process-wide sync engine shared by the listener service, the worker and this API. */
    @JvmStatic
    fun engine(context: Context): WearSyncEngine {
        engineInstance?.let { return it }
        return synchronized(this) {
            engineInstance ?: run {
                val app = context.applicationContext
                val state = SharedPreferencesKeyValueStore.state(app)
                val creds = credentials(app)
                WearSyncEngine(
                    credentialsProvider = { creds.load() },
                    apiFactory = { HttpTrackerApiClient(it) },
                    queue = PendingActionQueue(state, onDropped = {
                        androidLogger.log("offline queue full; dropped oldest action ${it.clientActionId}", null)
                    }),
                    dedup = ActionDeduplicator(state),
                    cache = SnapshotCache(state),
                    publisher = DataLayerSnapshotPublisher(app),
                    scheduler = WorkManagerRetryScheduler(app),
                    logger = androidLogger,
                    phoneAliases = aliases(app),
                    rejections = RejectionLog(state),
                ).also { engineInstance = it }
            }
        }
    }

    /**
     * Pushes a snapshot JSON (shape of `GET /api/v1/wear/snapshot`) to the watch as the
     * `/chronoweave/snapshot` DataItem, trimmed to < 4 KiB. Resolves to the encoded byte size.
     */
    @JvmStatic
    fun pushSnapshotToWatch(context: Context, snapshotJson: String): Task<Int> {
        val engine = engine(context)
        return runAsync { engine.pushSnapshot(snapshotJson, urgent = true) }
    }

    /**
     * Sends server URL + short-lived credential to every reachable watch running ChronoWeave
     * (falls back to all connected watches). A six-digit [pairingCode] is sent as a pairing
     * code; anything else as a wear-scoped token. Resolves to the number of watches reached.
     */
    @JvmStatic
    @JvmOverloads
    fun pushPairConfigToWatch(
        context: Context,
        serverUrl: String,
        pairingCode: String,
        ttlMs: Long = WearSyncProtocol.DEFAULT_PAIR_TTL_MS,
    ): Task<Int> {
        val app = context.applicationContext
        return runAsync {
            val now = System.currentTimeMillis()
            val payload = PairConfig(
                serverUrl = ServerUrlPolicy.normalize(serverUrl),
                credential = pairingCode.trim(),
                kind = PairCredentialKind.infer(pairingCode.trim()),
                issuedAtMs = now,
                expiresAtMs = now + ttlMs.coerceIn(30_000L, 15L * 60_000L),
            ).encode()

            val watches = queryWatches(app)
            val targets = watches.filter { it.hasChronoWeaveApp }.ifEmpty { watches }
            if (targets.isEmpty()) throw NoWatchConnectedException()

            val messageClient = Wearable.getMessageClient(app)
            var reached = 0
            var lastError: Exception? = null
            for (node in targets) {
                try {
                    Tasks.await(
                        messageClient.sendMessage(node.id, WearSyncProtocol.PATH_PAIR_CONFIG, payload),
                        AWAIT_SECONDS, TimeUnit.SECONDS,
                    )
                    reached++
                } catch (e: Exception) {
                    lastError = e
                }
            }
            if (reached == 0) throw lastError ?: NoWatchConnectedException()
            reached
        }
    }

    /** Lists watches currently connected to this phone, nearby ones and ones with the app first. */
    @JvmStatic
    fun listConnectedWatches(context: Context): Task<List<WatchNode>> {
        val app = context.applicationContext
        return runAsync { queryWatches(app) }
    }

    /** JSON array for a Tauri `JSObject`/`JSArray`: `[{id, display_name, is_nearby, has_app}]`. */
    @JvmStatic
    fun watchesToJson(watches: List<WatchNode>): String =
        JSONArray().also { arr -> watches.forEach { arr.put(it.toJson()) } }.toString()

    /**
     * Stores the server URL and bearer token used to forward watch actions while the app is in
     * the background (token encrypted with an Android Keystore key), then retries any queued
     * actions. Throws [IllegalArgumentException] for an unacceptable URL. Blocking but fast;
     * call off the main thread if you can.
     */
    @JvmStatic
    fun savePhoneSyncCredentials(context: Context, serverUrl: String, accessToken: String) {
        val app = context.applicationContext
        credentials(app).save(serverUrl, accessToken)
        // A fresh token (sign-in, or the phone refreshed an expired one after an offline stretch) must wake the
        // queue now: REPLACE so a flush parked in a long exponential backoff (or one that ended on 401) does not
        // keep the watch's actions waiting, plus an immediate attempt on the bridge thread.
        WorkManagerRetryScheduler(app).scheduleFlush(replace = true)
        val engine = engine(app)
        executor.execute {
            try {
                engine.flushPending()
            } catch (e: Exception) {
                androidLogger.log("flush after new credentials failed", e)
            }
        }
    }

    /** Call on sign-out: forgets the token, offline queue and cached snapshot. */
    @JvmStatic
    fun clearPhoneSyncCredentials(context: Context) {
        val app = context.applicationContext
        credentials(app).clear()
        val engine = engine(app)
        engine.queue.clear()
        engine.rejections.clear()
        SnapshotCache(SharedPreferencesKeyValueStore.state(app)).clear()
        aliases(app).clear()
    }

    /** Retries queued watch actions now (e.g. when the app returns to the foreground). */
    @JvmStatic
    fun flushPendingActions(context: Context): Task<FlushResult> {
        val engine = engine(context)
        return runAsync { engine.flushPending() }
    }

    @JvmStatic
    fun pendingActionCount(context: Context): Int = engine(context).pendingCount()

    // -----------------------------------------------------------------------------------------

    private fun <T> runAsync(block: () -> T): Task<T> {
        val source = TaskCompletionSource<T>()
        executor.execute {
            try {
                source.setResult(block())
            } catch (e: Exception) {
                source.setException(e)
            }
        }
        return source.task
    }

    @Volatile
    private var aliasStore: PhoneEntryAliases? = null

    private fun aliases(app: Context): PhoneEntryAliases =
        aliasStore ?: synchronized(this) {
            aliasStore ?: PhoneEntryAliases(SharedPreferencesKeyValueStore.state(app)).also { aliasStore = it }
        }

    private fun credentials(app: Context): SecureCredentialStore =
        credentialStore ?: synchronized(this) {
            credentialStore ?: SecureCredentialStore(app).also { credentialStore = it }
        }

    private fun queryWatches(app: Context): List<WatchNode> {
        val nodes = Tasks.await(Wearable.getNodeClient(app).connectedNodes, AWAIT_SECONDS, TimeUnit.SECONDS)
        val withApp: Set<String> = try {
            Tasks.await(
                Wearable.getCapabilityClient(app)
                    .getCapability(WearSyncProtocol.CAPABILITY_WATCH_APP, CapabilityClient.FILTER_REACHABLE),
                AWAIT_SECONDS, TimeUnit.SECONDS,
            ).nodes.map { it.id }.toSet()
        } catch (e: Exception) {
            emptySet()
        }
        return nodes
            .map { WatchNode(it.id, it.displayName, it.isNearby, it.id in withApp) }
            .sortedWith(compareByDescending<WatchNode> { it.isNearby }.thenByDescending { it.hasChronoWeaveApp })
    }

    private const val AWAIT_SECONDS = 10L
}
