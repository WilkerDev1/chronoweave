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
        while (items.size > capacity) {
            val dropped = items.removeAt(0)
            onDropped(dropped)
            // An evicted offline START takes its dependants with it: a PAUSE/STOP/ADJUST/BOOKMARK that only knows
            // the START by `entry_client_ref` can never resolve on the server once the START itself is gone.
            val orphans = items.filter { it.entryClientRef == dropped.clientActionId }
            if (orphans.isNotEmpty()) {
                items.removeAll(orphans.toSet())
                orphans.forEach(onDropped)
            }
        }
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

/**
 * What the phone app (WebView) knows about entries it created offline (`tmp-*` ids).
 *
 * BT-only edge case: the phone starts a timer with no internet, pushes an optimistic snapshot over Bluetooth and the
 * watch shows it with its `tmp-*` id. A PAUSE/STOP/ADJUST/BOOKMARK tapped on the watch then carries that `tmp-*`
 * `entry_id`, which the server has never seen. The phone app reports, with every snapshot it pushes:
 *  * `phone_id_aliases`: `tmp-*` -> server id of creates that already reached the server;
 *  * `phone_pending_refs`: `tmp-*` ids whose create is still waiting in the phone's outbox.
 * The bridge rewrites resolvable ids just before forwarding, holds still-pending ones (strict FIFO), and drops the
 * ones the phone no longer knows at all (their create was rejected).
 */
class PhoneEntryAliases(
    private val store: KeyValueStore,
    private val capacity: Int = 512,
) {
    private val aliases: LinkedHashMap<String, String> = LinkedHashMap()

    /** Null until a phone build that reports pending refs has pushed at least once. */
    private var pending: Set<String>? = null

    init {
        load()
    }

    /** Merges a report from the phone app. Returns true if a new alias arrived or the pending set changed. */
    @Synchronized
    fun update(newAliases: Map<String, String>, pendingRefs: Set<String>?): Boolean {
        var changed = false
        for ((tmp, real) in newAliases) {
            if (!isPhoneLocalId(tmp) || real.isBlank() || isPhoneLocalId(real)) continue
            if (aliases[tmp] != real) {
                aliases.remove(tmp)
                aliases[tmp] = real
                changed = true
            }
        }
        while (aliases.size > capacity) aliases.remove(aliases.keys.first())
        val reported = pendingRefs?.filter(::isPhoneLocalId)?.toSet()
        if (reported != null && reported != pending) {
            pending = reported
            changed = true
        }
        if (changed) persist()
        return changed
    }

    @Synchronized
    fun resolve(id: String): String? = aliases[id]

    /** True / false once the phone reported its pending creates; null when it never did (older phone build). */
    @Synchronized
    fun isPending(id: String): Boolean? = pending?.contains(id)

    @Synchronized
    fun clear() {
        aliases.clear()
        pending = null
        store.remove(KEY)
    }

    private fun load() {
        val raw = store.getString(KEY) ?: return
        try {
            val root = JSONObject(raw)
            val arr = root.optJSONArray("aliases") ?: JSONArray()
            for (i in 0 until arr.length()) {
                val pair = arr.getJSONArray(i)
                aliases[pair.getString(0)] = pair.getString(1)
            }
            root.optJSONArray("pending")?.let { p -> pending = (0 until p.length()).map { p.getString(it) }.toSet() }
        } catch (e: JSONException) {
            store.remove(KEY)
        }
    }

    private fun persist() {
        val arr = JSONArray()
        aliases.forEach { (k, v) -> arr.put(JSONArray().put(k).put(v)) }
        val root = JSONObject().put("aliases", arr)
        pending?.let { root.put("pending", JSONArray(it.toList())) }
        store.putString(KEY, root.toString())
    }

    companion object {
        const val KEY = "phone_entry_aliases_v1"
        const val PHONE_LOCAL_PREFIX = "tmp-"

        fun isPhoneLocalId(id: String?): Boolean = id != null && id.startsWith(PHONE_LOCAL_PREFIX)
    }
}

/**
 * `client_action_id`s the server refused permanently (HTTP 4xx, unknown action, never-resolved phone entry, invalid
 * payload). Echoed in `rejected_action_ids` so the watch can tell a refusal from a transport ack, keep its draft and
 * stop retrying only that operation. Bounded by [capacity] and [ttlMs]; newest last.
 */
class RejectionLog(
    private val store: KeyValueStore,
    private val capacity: Int = 64,
    private val ttlMs: Long = 7L * 24L * 60L * 60L * 1000L,
    private val clock: Clock = Clock.SYSTEM,
) {
    private val seen: LinkedHashMap<String, Long> = load()

    @Synchronized
    fun record(clientActionId: String) {
        seen.remove(clientActionId)
        seen[clientActionId] = clock.nowMs()
        while (seen.size > capacity) seen.remove(seen.keys.first())
        persist()
    }

    @Synchronized
    fun contains(clientActionId: String): Boolean = seen.containsKey(clientActionId)

    /** The most recent rejections, oldest first. */
    @Synchronized
    fun recentIds(limit: Int): List<String> {
        val cutoff = clock.nowMs() - ttlMs
        if (seen.values.any { it < cutoff }) {
            seen.entries.removeAll { it.value < cutoff }
            persist()
        }
        return seen.keys.toList().takeLast(limit.coerceAtLeast(0))
    }

    @Synchronized
    fun clear() {
        seen.clear()
        store.remove(KEY)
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
            store.remove(KEY)
        }
        return out
    }

    private fun persist() {
        val arr = JSONArray()
        seen.forEach { (id, ts) -> arr.put(JSONArray().put(id).put(ts)) }
        store.putString(KEY, arr.toString())
    }

    companion object {
        const val KEY = "rejected_actions_v1"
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
