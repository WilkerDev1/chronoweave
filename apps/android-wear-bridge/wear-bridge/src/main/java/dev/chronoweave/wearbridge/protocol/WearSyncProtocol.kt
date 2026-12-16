package dev.chronoweave.wearbridge.protocol

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

/**
 * Shared wire contract between the ChronoWeave phone app and the Wear OS app over the
 * Google Play Services Wearable Data Layer (Bluetooth).
 *
 * This file deliberately depends only on the Kotlin stdlib and `org.json` (part of the Android
 * framework) so the Wear OS module can compile the very same source file instead of keeping a
 * hand-copied twin in sync. See INTEGRATION.md.
 *
 * | Path                          | Transport | Direction      | Payload                     |
 * |-------------------------------|-----------|----------------|-----------------------------|
 * | `/chronoweave/snapshot`       | DataItem  | phone -> watch | [WearSnapshot], < 4 KiB     |
 * | `/chronoweave/action`         | Message   | watch -> phone | [WearAction]                |
 * | `/chronoweave/request_sync`   | Message   | watch -> phone | [RequestSync] (may be empty)|
 * | `/chronoweave/pair_config`    | Message   | phone -> watch | [PairConfig]                |
 *
 * All payloads are UTF-8 JSON with snake_case keys. Decoders ignore unknown keys so either side
 * can add optional fields without a lock-step release.
 *
 * The same action and snapshot JSON is used over HTTP: `POST /api/v1/wear/action` (header
 * `Idempotency-Key: <client_action_id>`, response = snapshot) and `GET /api/v1/wear/snapshot`.
 * Pairing: `POST /api/v1/auth/wear-pair/exchange` with `{"code":"123456"}`.
 *
 * `apps/wear-os/.../sync/Protocol.kt` parses the very same schema with kotlinx.serialization;
 * both modules carry an identical canonical fixture in their unit tests.
 */
object WearSyncProtocol {
    const val PROTOCOL_VERSION = 1

    const val PATH_PREFIX = "/chronoweave"
    const val PATH_SNAPSHOT = "$PATH_PREFIX/snapshot"
    const val PATH_ACTION = "$PATH_PREFIX/action"
    const val PATH_REQUEST_SYNC = "$PATH_PREFIX/request_sync"
    const val PATH_PAIR_CONFIG = "$PATH_PREFIX/pair_config"

    /** DataMap key holding the snapshot JSON bytes inside the `/chronoweave/snapshot` DataItem. */
    const val DATA_KEY_SNAPSHOT_JSON = "snapshot_json"

    /** DataMap key that changes on every push so identical snapshots still fire `onDataChanged`. */
    const val DATA_KEY_PUSHED_AT_MS = "pushed_at_ms"

    /** Capability advertised by the Wear OS app (declare it in the watch's `wear.xml`). */
    const val CAPABILITY_WATCH_APP = "chronoweave_wear_app"

    /** Capability advertised by the phone app (declared by this library's `wear.xml`). */
    const val CAPABILITY_PHONE_APP = "chronoweave_phone_app"

    /** Snapshot payloads must be strictly smaller than this many UTF-8 bytes. */
    const val MAX_SNAPSHOT_BYTES = 4096
    const val MAX_ACTION_BYTES = 1024
    const val MAX_REQUEST_SYNC_BYTES = 512
    const val MAX_PAIR_CONFIG_BYTES = 2048

    /** Largest single bezel adjustment accepted (+/- 24 h). */
    const val MAX_ADJUST_DELTA_SECS = 24L * 60L * 60L

    /** Largest focus target a START may carry (24 h). */
    const val MAX_FOCUS_TARGET_SECS = 24L * 60L * 60L

    /** `entry_client_ref` is the `client_action_id` of an offline START (bounded for safety). */
    const val MAX_ENTRY_CLIENT_REF_CHARS = 128

    /** Server endpoints shared by the phone bridge and the watch's direct path. */
    const val HTTP_ACTION = "/api/v1/wear/action"
    const val HTTP_SNAPSHOT = "/api/v1/wear/snapshot"
    const val HTTP_PAIR_EXCHANGE = "/api/v1/auth/wear-pair/exchange"
    const val HEADER_IDEMPOTENCY_KEY = "Idempotency-Key"

    /** Guided Pomodoro (newer servers only; older ones answer 404 and the watch runs a local countdown). */
    const val HTTP_POMODORO = "/api/v1/pomodoro"
    const val HTTP_POMODORO_START = "/api/v1/pomodoro/start"
    const val HTTP_POMODORO_BREAK = "/api/v1/pomodoro/break"
    const val HTTP_POMODORO_SKIP = "/api/v1/pomodoro/skip"

    /** Default lifetime of a pairing code pushed to the watch. */
    const val DEFAULT_PAIR_TTL_MS = 5L * 60L * 1000L

    private val CLIENT_ACTION_ID = Regex("^[A-Za-z0-9_-]{8,64}$")
    private val SIX_DIGIT_CODE = Regex("^[0-9]{6}$")

    fun isValidClientActionId(id: String): Boolean = CLIENT_ACTION_ID.matches(id)

    fun isSixDigitPairingCode(code: String): Boolean = SIX_DIGIT_CODE.matches(code)
}

/** Thrown for any malformed, invalid or oversized wire payload. */
class WearProtocolException(message: String, cause: Throwable? = null) :
    IllegalArgumentException(message, cause)

// ---------------------------------------------------------------------------------------------
// Actions (watch -> phone)
// ---------------------------------------------------------------------------------------------

enum class WearActionType(val wire: String) {
    START("start"),
    PAUSE("pause"),
    RESUME("resume"),
    STOP("stop"),
    ADJUST("adjust"),

    /**
     * «Marca este momento»: a timestamped bookmark on a running entry (the server appends one line to its notes).
     * Exactly one of `entry_id` / `entry_client_ref`; no favorite, project, tag, delta, focus or free text.
     */
    BOOKMARK("bookmark");

    companion object {
        fun fromWire(value: String): WearActionType =
            values().firstOrNull { it.wire == value }
                ?: throw WearProtocolException("unknown action '$value'")
    }
}

/**
 * One user intent from the watch. `client_action_id` is generated once on the watch and reused on
 * every retry; the phone and the server both deduplicate on it.
 *
 * An entry the watch created offline has no server id yet: the watch then sends
 * `entry_client_ref` (the `client_action_id` of that START) instead of `entry_id`, and the server
 * resolves it.
 *
 * A START needs no reference at all: with `project_id` and/or `tag_id` (Quick Start) the server
 * starts a timer on that project/tag; with nothing it starts a free, untagged timer.
 */
data class WearAction(
    val clientActionId: String,
    val action: WearActionType,
    val quickActivityId: String? = null,
    val entryId: String? = null,
    val adjustDeltaSecs: Long? = null,
    val clientTsMs: Long,
    val entryClientRef: String? = null,
    val focusTargetSecs: Long? = null,
    /** START only: Quick Start on this project (`project_id`). */
    val projectId: String? = null,
    /** START only: Quick Start with this tag (`tag_id`). */
    val tagId: String? = null,
) {
    private val hasEntry: Boolean get() = !entryId.isNullOrBlank() || !entryClientRef.isNullOrBlank()
    private val hasBothEntries: Boolean get() = !entryId.isNullOrBlank() && !entryClientRef.isNullOrBlank()

    /** Throws [WearProtocolException] when the action is not executable as described. */
    fun validate(): WearAction {
        if (!WearSyncProtocol.isValidClientActionId(clientActionId)) {
            throw WearProtocolException("client_action_id must match [A-Za-z0-9_-]{8,64}")
        }
        if (clientTsMs <= 0L) throw WearProtocolException("client_ts_ms must be positive")
        when (action) {
            // Every reference is optional: a bare START is a free (unfiltered) Quick Start.
            WearActionType.START -> Unit
            WearActionType.PAUSE, WearActionType.RESUME, WearActionType.STOP ->
                if (!hasEntry) {
                    throw WearProtocolException("${action.wire} requires entry_id or entry_client_ref")
                }
            WearActionType.ADJUST -> {
                if (!hasEntry) throw WearProtocolException("adjust requires entry_id or entry_client_ref")
                val delta = adjustDeltaSecs
                    ?: throw WearProtocolException("adjust requires adjust_delta_secs")
                if (delta == 0L || kotlin.math.abs(delta) > WearSyncProtocol.MAX_ADJUST_DELTA_SECS) {
                    throw WearProtocolException("adjust_delta_secs must be non-zero and within +/-24h")
                }
            }
            WearActionType.BOOKMARK -> {
                if (!hasEntry || hasBothEntries) {
                    throw WearProtocolException("bookmark requires exactly one of entry_id or entry_client_ref")
                }
                if (quickActivityId != null) throw WearProtocolException("quick_activity_id is not valid for bookmark")
            }
        }
        if (action != WearActionType.ADJUST && adjustDeltaSecs != null) {
            throw WearProtocolException("adjust_delta_secs is only valid for adjust")
        }
        focusTargetSecs?.let { f ->
            if (action != WearActionType.START) throw WearProtocolException("focus_target_secs is only valid for start")
            if (f <= 0L || f > WearSyncProtocol.MAX_FOCUS_TARGET_SECS) {
                throw WearProtocolException("focus_target_secs must be within 1..86400")
            }
        }
        if (action != WearActionType.START && (projectId != null || tagId != null)) {
            throw WearProtocolException("project_id / tag_id are only valid for start")
        }
        for ((field, v) in listOf("project_id" to projectId, "tag_id" to tagId)) {
            if (v != null && (v.isBlank() || v.length > WearSyncProtocol.MAX_ENTRY_CLIENT_REF_CHARS)) {
                throw WearProtocolException("$field must be 1..${WearSyncProtocol.MAX_ENTRY_CLIENT_REF_CHARS} chars")
            }
        }
        entryClientRef?.let { r ->
            if (r.isBlank() || r.length > WearSyncProtocol.MAX_ENTRY_CLIENT_REF_CHARS) {
                throw WearProtocolException("entry_client_ref must be 1..${WearSyncProtocol.MAX_ENTRY_CLIENT_REF_CHARS} chars")
            }
        }
        return this
    }

    fun toJson(): JSONObject = JSONObject().apply {
        put("client_action_id", clientActionId)
        put("action", action.wire)
        quickActivityId?.let { put("quick_activity_id", it) }
        entryId?.let { put("entry_id", it) }
        entryClientRef?.let { put("entry_client_ref", it) }
        adjustDeltaSecs?.let { put("adjust_delta_secs", it) }
        focusTargetSecs?.let { put("focus_target_secs", it) }
        projectId?.let { put("project_id", it) }
        tagId?.let { put("tag_id", it) }
        put("client_ts_ms", clientTsMs)
    }

    fun encode(): ByteArray {
        validate()
        val bytes = toJson().toString().toByteArray(Charsets.UTF_8)
        if (bytes.size > WearSyncProtocol.MAX_ACTION_BYTES) {
            throw WearProtocolException("action payload ${bytes.size}B exceeds ${WearSyncProtocol.MAX_ACTION_BYTES}B")
        }
        return bytes
    }

    companion object {
        fun decode(bytes: ByteArray): WearAction {
            if (bytes.size > WearSyncProtocol.MAX_ACTION_BYTES) {
                throw WearProtocolException("action payload ${bytes.size}B exceeds ${WearSyncProtocol.MAX_ACTION_BYTES}B")
            }
            return fromJson(parseObject(bytes))
        }

        fun fromJson(json: JSONObject): WearAction = wrap {
            WearAction(
                clientActionId = json.requireString("client_action_id"),
                action = WearActionType.fromWire(json.requireString("action")),
                quickActivityId = json.optStringOrNull("quick_activity_id"),
                entryId = json.optStringOrNull("entry_id"),
                adjustDeltaSecs = json.optLongOrNull("adjust_delta_secs"),
                clientTsMs = json.getLong("client_ts_ms"),
                entryClientRef = json.optStringOrNull("entry_client_ref"),
                focusTargetSecs = json.optLongOrNull("focus_target_secs"),
                projectId = json.optStringOrNull("project_id"),
                tagId = json.optStringOrNull("tag_id"),
            ).validate()
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Request sync (watch -> phone)
// ---------------------------------------------------------------------------------------------

/** Ask the phone to push the latest snapshot. An empty message body is also accepted. */
data class RequestSync(val reason: String? = null, val clientTsMs: Long? = null) {
    fun encode(): ByteArray = JSONObject().apply {
        reason?.let { put("reason", it) }
        clientTsMs?.let { put("client_ts_ms", it) }
    }.toString().toByteArray(Charsets.UTF_8)

    companion object {
        fun decode(bytes: ByteArray?): RequestSync {
            if (bytes == null || bytes.isEmpty()) return RequestSync()
            if (bytes.size > WearSyncProtocol.MAX_REQUEST_SYNC_BYTES) {
                throw WearProtocolException("request_sync payload too large")
            }
            val json = parseObject(bytes)
            return wrap { RequestSync(json.optStringOrNull("reason"), json.optLongOrNull("client_ts_ms")) }
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Pair config (phone -> watch)
// ---------------------------------------------------------------------------------------------

enum class PairCredentialKind(val wire: String) {
    /** Six-digit code the watch exchanges for its own token (`POST /api/v1/auth/wear-pair/exchange`). */
    PAIRING_CODE("pairing_code"),

    /** Pre-minted, wear-scoped, short-lived bearer token. */
    SCOPED_TOKEN("scoped_token");

    companion object {
        fun fromWire(value: String): PairCredentialKind =
            values().firstOrNull { it.wire == value }
                ?: throw WearProtocolException("unknown credential kind '$value'")

        fun infer(credential: String): PairCredentialKind =
            if (WearSyncProtocol.isSixDigitPairingCode(credential)) PAIRING_CODE else SCOPED_TOKEN
    }
}

/**
 * Sent as a Message (never a DataItem) so the credential is not persisted or replicated by the
 * Data Layer. Transport is the paired node's encrypted Bluetooth link.
 */
data class PairConfig(
    val serverUrl: String,
    val credential: String,
    val kind: PairCredentialKind,
    val issuedAtMs: Long,
    val expiresAtMs: Long,
) {
    fun isExpired(nowMs: Long): Boolean = nowMs >= expiresAtMs

    fun validate(): PairConfig {
        if (serverUrl.isBlank()) throw WearProtocolException("server_url is required")
        if (expiresAtMs <= issuedAtMs) throw WearProtocolException("expires_at_ms must be after issued_at_ms")
        when (kind) {
            PairCredentialKind.PAIRING_CODE -> if (!WearSyncProtocol.isSixDigitPairingCode(credential)) {
                throw WearProtocolException("pairing_code must be exactly six digits")
            }
            PairCredentialKind.SCOPED_TOKEN -> if (credential.length !in 16..1024 || credential.any { it.isWhitespace() }) {
                throw WearProtocolException("scoped token must be 16..1024 non-whitespace chars")
            }
        }
        return this
    }

    fun encode(): ByteArray {
        validate()
        val bytes = JSONObject().apply {
            put("v", WearSyncProtocol.PROTOCOL_VERSION)
            put("server_url", serverUrl)
            put("kind", kind.wire)
            put("credential", credential)
            put("issued_at_ms", issuedAtMs)
            put("expires_at_ms", expiresAtMs)
        }.toString().toByteArray(Charsets.UTF_8)
        if (bytes.size > WearSyncProtocol.MAX_PAIR_CONFIG_BYTES) throw WearProtocolException("pair_config too large")
        return bytes
    }

    /** Never log the credential. */
    override fun toString(): String =
        "PairConfig(serverUrl=$serverUrl, kind=${kind.wire}, credential=<redacted>, expiresAtMs=$expiresAtMs)"

    companion object {
        fun decode(bytes: ByteArray): PairConfig {
            if (bytes.size > WearSyncProtocol.MAX_PAIR_CONFIG_BYTES) throw WearProtocolException("pair_config too large")
            val json = parseObject(bytes)
            return wrap {
                PairConfig(
                    serverUrl = json.requireString("server_url"),
                    credential = json.requireString("credential"),
                    kind = PairCredentialKind.fromWire(json.requireString("kind")),
                    issuedAtMs = json.getLong("issued_at_ms"),
                    expiresAtMs = json.getLong("expires_at_ms"),
                ).validate()
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Snapshot (phone -> watch)
// ---------------------------------------------------------------------------------------------

enum class TimerRunState(val wire: String) {
    RUNNING("running"),
    PAUSED("paused");

    companion object {
        fun fromWire(value: String): TimerRunState =
            values().firstOrNull { it.wire == value }
                ?: throw WearProtocolException("unknown timer state '$value'")
    }
}

/**
 * An active (running or paused) timer. `elapsed_ms` is exact as of the snapshot's
 * `server_time_ms`; the watch adds `(now - server_time_ms)` while [state] is running.
 *
 * `accumulated_ms` / `running_since_ms` are the server's raw clock (redundant with `elapsed_ms`,
 * dropped first when trimming). `client_ref` is the `client_action_id` of the watch START that
 * created the entry, so the watch can map its local id to the server id.
 */
data class ActiveTimer(
    val entryId: String,
    val name: String,
    val state: TimerRunState,
    val elapsedMs: Long,
    val color: String? = null,
    val quickActivityId: String? = null,
    val accumulatedMs: Long? = null,
    val runningSinceMs: Long? = null,
    val clientRef: String? = null,
    /** Optional emoji of the entry's activity; the watch falls back to the color dot when absent. */
    val icon: String? = null,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("entry_id", entryId)
        put("name", name)
        color?.let { put("color", it) }
        put("state", state.wire)
        put("elapsed_ms", elapsedMs)
        accumulatedMs?.let { put("accumulated_ms", it) }
        runningSinceMs?.let { put("running_since_ms", it) }
        quickActivityId?.let { put("quick_activity_id", it) }
        clientRef?.let { put("client_ref", it) }
        icon?.let { put("icon", it) }
    }

    companion object {
        /**
         * Also tolerates the server's compact shape (`id`, `title`, `color_hex`, no `elapsed_ms`):
         * elapsed is then derived from `accumulated_ms + (server_time_ms - running_since_ms)`.
         */
        fun fromJson(json: JSONObject, serverTimeMs: Long = 0L): ActiveTimer {
            val runningSince = json.optLongOrNull("running_since_ms")
            val accumulated = json.optLongOrNull("accumulated_ms")?.coerceAtLeast(0L)
            val state = json.optStringOrNull("state")?.let(TimerRunState::fromWire)
                ?: if (runningSince != null) TimerRunState.RUNNING else TimerRunState.PAUSED
            val elapsed = json.optLongOrNull("elapsed_ms") ?: when {
                accumulated == null -> 0L
                state == TimerRunState.RUNNING && runningSince != null && serverTimeMs > 0L ->
                    accumulated + (serverTimeMs - runningSince).coerceAtLeast(0L)
                else -> accumulated
            }
            return ActiveTimer(
                entryId = json.optStringOrNull("entry_id") ?: json.requireString("id"),
                name = json.optStringOrNull("name") ?: json.optStringOrNull("title") ?: "",
                state = state,
                elapsedMs = elapsed.coerceAtLeast(0L),
                color = json.optStringOrNull("color") ?: json.optStringOrNull("color_hex"),
                quickActivityId = json.optStringOrNull("quick_activity_id"),
                accumulatedMs = accumulated,
                runningSinceMs = runningSince,
                clientRef = json.optStringOrNull("client_ref"),
                icon = json.optStringOrNull("icon"),
            )
        }
    }
}

/** A favorite pinned to the watch (`pinned_to_wear`). */
data class QuickActivitySummary(
    val id: String,
    val name: String,
    val color: String? = null,
    val icon: String? = null,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("id", id)
        put("name", name)
        color?.let { put("color", it) }
        icon?.let { put("icon", it) }
    }

    companion object {
        fun fromJson(json: JSONObject) = QuickActivitySummary(
            id = json.requireString("id"),
            name = json.optStringOrNull("name") ?: json.optStringOrNull("title") ?: "",
            color = json.optStringOrNull("color") ?: json.optStringOrNull("color_hex"),
            icon = json.optStringOrNull("icon"),
        )
    }
}

/** A non-archived project offered by the watch's Quick Start picker (`projects`). */
data class ProjectSummary(
    val id: String,
    val name: String,
    val color: String? = null,
    val icon: String? = null,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("id", id)
        put("name", name)
        color?.let { put("color", it) }
        icon?.let { put("icon", it) }
    }

    companion object {
        fun fromJson(json: JSONObject) = ProjectSummary(
            id = json.requireString("id"),
            name = json.optStringOrNull("name") ?: "",
            color = json.optStringOrNull("color"),
            icon = json.optStringOrNull("icon"),
        )
    }
}

/** A non-archived tag offered by the watch's Quick Start picker (`tags`). */
data class TagSummary(
    val id: String,
    val name: String,
    val color: String? = null,
    val icon: String? = null,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("id", id)
        put("name", name)
        color?.let { put("color", it) }
        icon?.let { put("icon", it) }
    }

    companion object {
        fun fromJson(json: JSONObject) = TagSummary(
            id = json.requireString("id"),
            name = json.optStringOrNull("name") ?: "",
            color = json.optStringOrNull("color"),
            icon = json.optStringOrNull("icon"),
        )
    }
}

/** Goal progress for the wrist. `pacing` is `on_track | ahead | behind | met` (null = unknown). */
data class GoalSummary(
    val id: String,
    val name: String,
    val actualMs: Long,
    val targetMs: Long,
    val pacing: String? = null,
    /** Optional, free-form ("day" | "week" | ...); absent in the canonical server payload. */
    val period: String? = null,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("id", id)
        put("name", name)
        put("actual_ms", actualMs)
        put("target_ms", targetMs)
        pacing?.let { put("pacing", it) }
        period?.let { put("period", it) }
    }

    companion object {
        /** Also reads the legacy `progress_ms` key emitted by earlier bridge builds. */
        fun fromJson(json: JSONObject) = GoalSummary(
            id = json.requireString("id"),
            name = json.optStringOrNull("name") ?: json.optStringOrNull("title") ?: "",
            actualMs = (json.optLongOrNull("actual_ms") ?: json.optLongOrNull("progress_ms") ?: 0L).coerceAtLeast(0L),
            targetMs = json.optLong("target_ms", 0L).coerceAtLeast(0L),
            pacing = json.optStringOrNull("pacing")?.lowercase(),
            period = json.optStringOrNull("period"),
        )
    }
}

/**
 * Guided Pomodoro session for the wrist (mirrors the server's `PomodoroSession`, trimmed):
 * `phase` is `idle | focus | short_break | long_break`; `due_at_ms` is when the running focus block or break
 * completes (server clock, null while paused or idle); `remaining_seconds` is a snapshot (0 + idle = break ready).
 * During focus the watch derives the countdown from the linked [entryId] timer's real segments.
 */
data class PomodoroSummary(
    val phase: String,
    val cycleIndex: Int = 1,
    val cyclesPerLongBreak: Int = 4,
    val focusSeconds: Long,
    val shortSeconds: Long,
    val longSeconds: Long,
    val entryId: String? = null,
    val blockId: String? = null,
    val dueAtMs: Long? = null,
    val paused: Boolean = false,
    val remainingSeconds: Long? = null,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("phase", phase)
        put("cycle_index", cycleIndex)
        put("cycles_per_long_break", cyclesPerLongBreak)
        put("focus_seconds", focusSeconds)
        put("short_seconds", shortSeconds)
        put("long_seconds", longSeconds)
        entryId?.let { put("entry_id", it) }
        blockId?.let { put("block_id", it) }
        dueAtMs?.let { put("due_at_ms", it) }
        if (paused) put("paused", true)
        remainingSeconds?.let { put("remaining_seconds", it) }
    }

    companion object {
        val PHASES = setOf("idle", "focus", "short_break", "long_break")

        /**
         * Reads the compact snapshot shape and the server's full session (`due_at` RFC 3339, `*_seconds`).
         * Returns null for an unknown phase or non-positive durations, so a bad block never breaks the snapshot.
         */
        fun fromJson(json: JSONObject): PomodoroSummary? {
            val phase = json.optStringOrNull("phase")?.lowercase()?.takeIf { it in PHASES } ?: return null
            val focus = json.optLongOrNull("focus_seconds") ?: json.optLongOrNull("focus_secs") ?: return null
            val short = json.optLongOrNull("short_seconds") ?: json.optLongOrNull("short_secs") ?: 300L
            val long = json.optLongOrNull("long_seconds") ?: json.optLongOrNull("long_secs") ?: 1200L
            if (focus <= 0L || short <= 0L || long <= 0L) return null
            val cycles = (json.optLongOrNull("cycles_per_long_break") ?: 4L).toInt().coerceIn(1, 12)
            return PomodoroSummary(
                phase = phase,
                cycleIndex = (json.optLongOrNull("cycle_index") ?: 1L).toInt().coerceIn(1, cycles),
                cyclesPerLongBreak = cycles,
                focusSeconds = focus,
                shortSeconds = short,
                longSeconds = long,
                entryId = json.optStringOrNull("entry_id"),
                blockId = json.optStringOrNull("block_id"),
                dueAtMs = json.optLongOrNull("due_at_ms") ?: json.optStringOrNull("due_at")?.let(::parseRfc3339Ms),
                paused = json.optBoolean("paused", false),
                remainingSeconds = json.optLongOrNull("remaining_seconds")?.coerceAtLeast(0L),
            )
        }

        /** Body of `GET /api/v1/pomodoro` (`{"session": {...} | null}`); null when there is no usable session. */
        fun fromSessionResponse(body: String): PomodoroSummary? = try {
            val root = JSONObject(body)
            val session = if (root.has("session")) root.optJSONObject("session") else root
            session?.let(::fromJson)
        } catch (e: JSONException) {
            null
        }
    }
}

/** `#RRGGBB` only; anything else is dropped at the bridge (the watch re-validates contrast). */
fun normalizeAccentHex(raw: String?): String? =
    raw?.trim()?.takeIf { Regex("^#[0-9A-Fa-f]{6}$").matches(it) }?.uppercase()

/**
 * Minimal RFC 3339 / ISO-8601 UTC-offset parser (`2026-03-02T10:25:00Z`, fractional seconds, `+02:00`).
 * Dependency-free so it works on minSdk 24 without java.time desugaring. Null when malformed.
 */
fun parseRfc3339Ms(raw: String): Long? {
    val m = Regex("^(\\d{4})-(\\d{2})-(\\d{2})[Tt ](\\d{2}):(\\d{2}):(\\d{2})(\\.\\d+)?([Zz]|[+-]\\d{2}:\\d{2})$")
        .matchEntire(raw.trim()) ?: return null
    val g = m.groupValues
    val y = g[1].toLong(); val mo = g[2].toInt(); val d = g[3].toInt()
    val h = g[4].toInt(); val mi = g[5].toInt(); val se = g[6].toInt()
    if (mo !in 1..12 || d !in 1..31 || h > 23 || mi > 59 || se > 60) return null
    val millis = g[7].takeIf { it.isNotEmpty() }?.drop(1)?.padEnd(3, '0')?.take(3)?.toLong() ?: 0L
    // Days from civil (Howard Hinnant), proleptic Gregorian.
    val yy = if (mo <= 2) y - 1 else y
    val era = Math.floorDiv(yy, 400L)
    val yoe = yy - era * 400
    val mp = (mo + 9) % 12
    val doy = (153 * mp + 2) / 5 + d - 1
    val doe = yoe * 365 + yoe / 4 - yoe / 100 + doy
    val days = era * 146_097 + doe - 719_468
    val offsetMin = when (val z = g[8]) {
        "Z", "z" -> 0
        else -> (if (z[0] == '-') -1 else 1) * (z.substring(1, 3).toInt() * 60 + z.substring(4, 6).toInt())
    }
    return ((days * 86_400L + h * 3_600L + mi * 60L + se) - offsetMin * 60L) * 1000L + millis
}

/**
 * Compact state the watch renders from. The first six fields come from the server's
 * `GET /api/v1/wear/snapshot`; `acked_action_ids`, `stale` and `pending_phone_actions` are
 * stamped by the phone bridge (the server may send them too). All of them are optional on read.
 */
data class WearSnapshot(
    val serverTimeMs: Long,
    val todayTotalMs: Long,
    val dailyGoalTargetMs: Long? = null,
    val activeTimers: List<ActiveTimer> = emptyList(),
    val quickActivities: List<QuickActivitySummary> = emptyList(),
    val goalsSummary: List<GoalSummary> = emptyList(),
    /** Recently accepted `client_action_id`s; the watch may clear them from its outbox. */
    val ackedActionIds: List<String> = emptyList(),
    /** Actions the phone holds in its offline queue, not yet confirmed by the server. */
    val pendingPhoneActions: Int = 0,
    /** True when the phone could not reach the server and served its cached copy. */
    val stale: Boolean = false,
    /** True when lists or names were trimmed to fit [WearSyncProtocol.MAX_SNAPSHOT_BYTES]. */
    val truncated: Boolean = false,
    /** Optional OLED accent picked in the web app (`#RRGGBB`); the watch falls back to Copper Ember. */
    val accentDarkHex: String? = null,
    /** Optional guided Pomodoro session (absent on older servers/phones). */
    val pomodoro: PomodoroSummary? = null,
    /** Optional Quick Start projects (absent on older servers; omitted from JSON when empty). */
    val projects: List<ProjectSummary> = emptyList(),
    /** Optional Quick Start tags (absent on older servers; omitted from JSON when empty). */
    val tags: List<TagSummary> = emptyList(),
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("v", WearSyncProtocol.PROTOCOL_VERSION)
        put("server_time_ms", serverTimeMs)
        put("today_total_ms", todayTotalMs)
        dailyGoalTargetMs?.let { put("daily_goal_target_ms", it) }
        put("active_timers", JSONArray().also { a -> activeTimers.forEach { a.put(it.toJson()) } })
        put("quick_activities", JSONArray().also { a -> quickActivities.forEach { a.put(it.toJson()) } })
        put("goals_summary", JSONArray().also { a -> goalsSummary.forEach { a.put(it.toJson()) } })
        put("acked_action_ids", JSONArray(ackedActionIds))
        put("stale", stale)
        put("pending_phone_actions", pendingPhoneActions)
        if (truncated) put("truncated", true)
        accentDarkHex?.let { put("accent_dark_hex", it) }
        pomodoro?.let { put("pomodoro", it.toJson()) }
        if (projects.isNotEmpty()) put("projects", JSONArray().also { a -> projects.forEach { a.put(it.toJson()) } })
        if (tags.isNotEmpty()) put("tags", JSONArray().also { a -> tags.forEach { a.put(it.toJson()) } })
    }

    /** Raw encode without size enforcement. Prefer [encodeBounded] for anything sent to a watch. */
    fun encodeRaw(): ByteArray = toJson().toString().toByteArray(Charsets.UTF_8)

    /**
     * Encodes the snapshot strictly under [limitBytes], trimming in order of least importance:
     * icons and long names, acked ids, then Quick Start tags and projects, then quick activities and
     * goals from the tail, and only as a last resort trailing active timers. Tags and projects are
     * kept whole whenever the snapshot fits. Order is preserved; running state is never altered.
     */
    fun encodeBounded(limitBytes: Int = WearSyncProtocol.MAX_SNAPSHOT_BYTES): ByteArray {
        encodeRaw().let { if (it.size < limitBytes) return it }

        var s = copy(
            truncated = true,
            // elapsed_ms alone is enough for the watch; the raw clock fields are redundant.
            activeTimers = activeTimers.map { it.copy(name = it.name.ellipsize(32), accumulatedMs = null, runningSinceMs = null, icon = null) },
            quickActivities = quickActivities.map { it.copy(name = it.name.ellipsize(24), icon = null) },
            goalsSummary = goalsSummary.map { it.copy(name = it.name.ellipsize(24)) },
            ackedActionIds = ackedActionIds.takeLast(4),
            projects = projects.map { it.copy(name = it.name.ellipsize(24)) },
            tags = tags.map { it.copy(name = it.name.ellipsize(24)) },
        )
        s.encodeRaw().let { if (it.size < limitBytes) return it }

        // Quick Start catalogs go before favorites, goals and timers: tags first, then projects.
        while (s.tags.isNotEmpty() || s.projects.isNotEmpty()) {
            s = if (s.tags.isNotEmpty()) s.copy(tags = s.tags.dropLast(1)) else s.copy(projects = s.projects.dropLast(1))
            s.encodeRaw().let { if (it.size < limitBytes) return it }
        }

        s = s.copy(
            quickActivities = s.quickActivities.take(12),
            goalsSummary = s.goalsSummary.take(3),
            activeTimers = s.activeTimers.map { it.copy(name = it.name.ellipsize(20)) },
        )
        while (true) {
            val bytes = s.encodeRaw()
            if (bytes.size < limitBytes) return bytes
            s = when {
                s.quickActivities.isNotEmpty() -> s.copy(quickActivities = s.quickActivities.dropLast(1))
                s.goalsSummary.isNotEmpty() -> s.copy(goalsSummary = s.goalsSummary.dropLast(1))
                s.ackedActionIds.isNotEmpty() -> s.copy(ackedActionIds = emptyList())
                s.pomodoro != null -> s.copy(pomodoro = null)
                s.activeTimers.size > 1 -> s.copy(activeTimers = s.activeTimers.dropLast(1))
                s.activeTimers.size == 1 && s.activeTimers[0].color != null ->
                    s.copy(activeTimers = listOf(s.activeTimers[0].copy(color = null, name = s.activeTimers[0].name.ellipsize(12))))
                else -> throw WearProtocolException("snapshot cannot fit in $limitBytes bytes")
            }
        }
    }

    companion object {
        fun decode(bytes: ByteArray): WearSnapshot = fromJson(parseObject(bytes))

        fun decode(json: String): WearSnapshot = decode(json.toByteArray(Charsets.UTF_8))

        /**
         * Accepts either the snapshot object itself or a wrapper `{ "snapshot": { ... } }`
         * (shape returned by `POST /api/v1/wear/action`).
         */
        fun fromJson(root: JSONObject): WearSnapshot = wrap {
            val json = root.optJSONObject("snapshot") ?: root
            val serverTimeMs = json.getLong("server_time_ms")
            WearSnapshot(
                serverTimeMs = serverTimeMs,
                todayTotalMs = json.optLong("today_total_ms", 0L).coerceAtLeast(0L),
                dailyGoalTargetMs = json.optLongOrNull("daily_goal_target_ms")?.takeIf { it > 0L },
                activeTimers = json.optArray("active_timers").mapObjects { ActiveTimer.fromJson(it, serverTimeMs) },
                quickActivities = json.optArray("quick_activities").mapObjects(QuickActivitySummary::fromJson),
                goalsSummary = json.optArray("goals_summary").mapObjects(GoalSummary::fromJson),
                ackedActionIds = json.optArray("acked_action_ids").mapStrings(),
                pendingPhoneActions = (json.optLongOrNull("pending_phone_actions")
                    ?: json.optLongOrNull("phone_pending_actions") ?: 0L).toInt().coerceAtLeast(0),
                stale = json.optBoolean("stale", false),
                truncated = json.optBoolean("truncated", false),
                accentDarkHex = normalizeAccentHex(json.optStringOrNull("accent_dark_hex")),
                pomodoro = json.optJSONObject("pomodoro")?.let(PomodoroSummary::fromJson),
                projects = json.optArray("projects").mapObjects(ProjectSummary::fromJson),
                tags = json.optArray("tags").mapObjects(TagSummary::fromJson),
            )
        }
    }
}

// ---------------------------------------------------------------------------------------------
// org.json helpers (Android's org.json returns "null" from optString for JSON null; avoid that)
// ---------------------------------------------------------------------------------------------

internal fun parseObject(bytes: ByteArray): JSONObject = try {
    JSONObject(String(bytes, Charsets.UTF_8))
} catch (e: JSONException) {
    throw WearProtocolException("payload is not a JSON object", e)
}

internal inline fun <T> wrap(block: () -> T): T = try {
    block()
} catch (e: JSONException) {
    throw WearProtocolException(e.message ?: "invalid JSON field", e)
}

internal fun JSONObject.optStringOrNull(key: String): String? =
    if (!has(key) || isNull(key)) null else optString(key).takeIf { it.isNotEmpty() }

internal fun JSONObject.requireString(key: String): String =
    optStringOrNull(key) ?: throw WearProtocolException("missing required field '$key'")

internal fun JSONObject.optLongOrNull(key: String): Long? =
    if (!has(key) || isNull(key)) null else getLong(key)

internal fun JSONObject.optArray(key: String): JSONArray =
    if (!has(key) || isNull(key)) JSONArray() else getJSONArray(key)

internal inline fun <T> JSONArray.mapObjects(transform: (JSONObject) -> T): List<T> =
    (0 until length()).map { transform(getJSONObject(it)) }

internal fun JSONArray.mapStrings(): List<String> =
    (0 until length()).mapNotNull { i -> if (isNull(i)) null else getString(i) }

internal fun String.ellipsize(maxChars: Int): String =
    if (length <= maxChars) this else take(maxChars - 1).trimEnd() + "…"
