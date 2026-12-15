package dev.chronoweave.wearbridge.sync

import dev.chronoweave.wearbridge.protocol.WearAction
import dev.chronoweave.wearbridge.protocol.WearProtocolException
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

/** Minimal persistent string store so sync logic is unit-testable without Android. */
interface KeyValueStore {
    fun getString(key: String): String?
    fun putString(key: String, value: String)
    fun remove(key: String)
}

class InMemoryKeyValueStore : KeyValueStore {
    private val map = HashMap<String, String>()
    @Synchronized override fun getString(key: String): String? = map[key]
    @Synchronized override fun putString(key: String, value: String) { map[key] = value }
    @Synchronized override fun remove(key: String) { map.remove(key) }
}

fun interface Clock {
    fun nowMs(): Long

    companion object {
        val SYSTEM = Clock { System.currentTimeMillis() }
    }
}

/**
 * Remembers which `client_action_id`s the phone has already accepted (forwarded to the server or
 * durably queued). The watch re-sends an action until it sees its id in `acked_action_ids`, so
 * the same message can legitimately arrive several times; only the first one is forwarded.
 *
 * Bounded by [capacity] (oldest evicted first) and by [ttlMs].
 */
class ActionDeduplicator(
    private val store: KeyValueStore,
    private val capacity: Int = 512,
    private val ttlMs: Long = 7L * 24L * 60L * 60L * 1000L,
    private val clock: Clock = Clock.SYSTEM,
) {
    /** id -> accepted-at ms, in insertion order. */
    private val seen: LinkedHashMap<String, Long> = load()

    @Synchronized
    fun isDuplicate(clientActionId: String): Boolean {
        prune()
        return seen.containsKey(clientActionId)
    }

    /** Records [clientActionId]. Returns true if it was new, false if it was a duplicate. */
    @Synchronized
    fun markAccepted(clientActionId: String): Boolean {
        prune()
        if (seen.containsKey(clientActionId)) return false
        seen[clientActionId] = clock.nowMs()
        while (seen.size > capacity) seen.remove(seen.keys.first())
        persist()
        return true
    }

    /** The most recently accepted ids, oldest first. */
    @Synchronized
    fun recentIds(limit: Int): List<String> = seen.keys.toList().takeLast(limit)

    @Synchronized
    fun size(): Int = seen.size

    private fun prune() {
        val cutoff = clock.nowMs() - ttlMs
        val it = seen.entries.iterator()
        var changed = false
        while (it.hasNext()) {
            if (it.next().value < cutoff) { it.remove(); changed = true }
        }
        if (changed) persist()
    }

    private fun load(): LinkedHashMap<String, Long> {
        val out = LinkedHashMap<String, Long>()
        val raw = store.getString(KEY) ?: return out
        try {
            val arr = JSONArray(raw)
            for (i in 0 until arr.length()) {
                val pair = arr.getJSONArray(i)
                out[pair.getString(0)] = pair.getLong(1)
            }
        } catch (e: JSONException) {
            store.remove(KEY) // corrupted: start fresh, server-side idempotency still protects us
        }
        return out
    }

    private fun persist() {
        val arr = JSONArray()
        seen.forEach { (id, ts) -> arr.put(JSONArray().put(id).put(ts)) }
        store.putString(KEY, arr.toString())
    }

    companion object {
        const val KEY = "dedup_seen_v1"
    }
}

/**
 * FIFO outbox of actions that could not be delivered to `tracker-server` yet. Order matters
 * (pause before stop), so delivery always drains from the head and stops at the first
 * retryable failure. Deduplicated by `client_action_id`.
 */
class PendingActionQueue(
    private val store: KeyValueStore,
    private val capacity: Int = 200,
    private val onDropped: (WearAction) -> Unit = {},
) {
    private val items: ArrayList<WearAction> = load()

    /** Returns false when an action with the same id is already queued. */
    @Synchronized
    fun enqueue(action: WearAction): Boolean {
        if (items.any { it.clientActionId == action.clientActionId }) return false
        items.add(action)
        while (items.size > capacity) onDropped(items.removeAt(0))
        persist()
        return true
    }

    @Synchronized
    fun peek(): WearAction? = items.firstOrNull()

    @Synchronized
    fun snapshot(): List<WearAction> = items.toList()

    @Synchronized
    fun remove(clientActionId: String) {
        if (items.removeAll { it.clientActionId == clientActionId }) persist()
    }

    @Synchronized
    fun size(): Int = items.size

    @Synchronized
    fun clear() {
        items.clear()
        persist()
    }

    private fun load(): ArrayList<WearAction> {
        val out = ArrayList<WearAction>()
        val raw = store.getString(KEY) ?: return out
        try {
            val arr = JSONArray(raw)
            for (i in 0 until arr.length()) {
                try {
                    out.add(WearAction.fromJson(arr.getJSONObject(i)))
                } catch (e: WearProtocolException) {
                    // skip a single bad entry rather than losing the whole queue
                }
            }
        } catch (e: JSONException) {
            store.remove(KEY)
        }
        return out
    }

    private fun persist() {
        val arr = JSONArray()
        items.forEach { arr.put(it.toJson()) }
        store.putString(KEY, arr.toString())
    }

    companion object {
        const val KEY = "pending_actions_v1"
    }
}

/** Last snapshot received from the server, served (marked stale) while offline. */
class SnapshotCache(private val store: KeyValueStore) {
    @Synchronized
    fun get(): String? = store.getString(KEY)

    @Synchronized
    fun put(normalizedSnapshotJson: String) = store.putString(KEY, normalizedSnapshotJson)

    @Synchronized
    fun clear() = store.remove(KEY)

    companion object {
        const val KEY = "last_snapshot_v1"

        /** Placeholder shown before the first successful sync. */
        fun emptySnapshotJson(nowMs: Long): String =
            JSONObject().put("server_time_ms", nowMs).put("today_total_ms", 0).toString()
    }
}
