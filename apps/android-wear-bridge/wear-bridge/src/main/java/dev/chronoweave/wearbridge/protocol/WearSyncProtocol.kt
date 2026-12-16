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

    /** `wear_caps` bit 0: `assign`, `title` and `note` (tracker-server `WEAR_CAP_EDIT_ACTIONS`). */
    const val CAP_EDIT_ACTIONS = 1

    /** `wear_caps` bit 1: `offline: true` replays keep `client_ts_ms` up to 30 days (`WEAR_CAP_OFFLINE_REPLAY`). */
    const val CAP_OFFLINE_REPLAY = 2

    /** Capabilities this bridge can forward; the published `wear_caps` is the server's value masked by these. */
    const val BRIDGE_WEAR_CAPS = CAP_EDIT_ACTIONS or CAP_OFFLINE_REPLAY

    /** `title` / `note` limits in characters (Unicode code points), as enforced by tracker-server. */
    const val MAX_TITLE_CHARS = 80
    const val MAX_NOTE_CHARS = 240

    /** The server honours a plain `client_ts_ms` only within this window; older replays need `offline: true`. */
    const val CLIENT_TS_WINDOW_MS = 10L * 60L * 1000L

    /** Oldest offline replay the server accepts (aligned with its 30-day receipt retention). */
    const val MAX_OFFLINE_AGE_MS = 30L * 24L * 60L * 60L * 1000L

    /** Indicative byte budget of `hilo` inside a snapshot (spec «Presupuesto»). */
    const val HILO_BUDGET_BYTES = 768

    /** Most recent permanent rejections echoed in `rejected_action_ids`. */
    const val MAX_REJECTED_IDS = 8

    private val CLIENT_ACTION_ID = Regex("^[A-Za-z0-9_-]{1,64}$")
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
    BOOKMARK("bookmark"),

    /**
     * Classify an entry (`wear_caps` bit 0): exactly one of `project_id`, `clear_project: true`, `add_tag_id`,
     * `remove_tag_id`; exactly one of `entry_id` / `entry_client_ref`. A project change on a remote entry needs
     * `if_revision`.
     */
    ASSIGN("assign"),

    /** Replace the entry description with `text` (1..80 characters). A remote entry needs `if_revision`. */
    TITLE("title"),

    /** Append `text` (1..240 characters) as one line of the entry notes; retries never duplicate it. */
    NOTE("note");

    /** True for the actions gated by `wear_caps` bit 0. */
    val isEdit: Boolean get() = this == ASSIGN || this == TITLE || this == NOTE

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
    /** START: Quick Start on this project (`project_id`); ASSIGN: move the entry to it. */
    val projectId: String? = null,
    /** START only: Quick Start with this tag (`tag_id`); travels together with [projectId]. */
    val tagId: String? = null,
    /** ASSIGN only: `clear_project: true` removes the entry's project. */
    val clearProject: Boolean? = null,
    /** ASSIGN only: add this tag. */
    val addTagId: String? = null,
    /** ASSIGN only: remove this tag. */
    val removeTagId: String? = null,
    /** TITLE / NOTE only: the reviewed text (never logged). */
    val text: String? = null,
    /** ASSIGN / TITLE / NOTE: the entry `revision` the watch saw. */
    val ifRevision: Long? = null,
    /** Gesture queued offline: the server keeps the original `client_ts_ms` (needs `wear_caps` bit 1). */
    val offline: Boolean? = null,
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
            WearActionType.BOOKMARK, WearActionType.ASSIGN, WearActionType.TITLE, WearActionType.NOTE -> {
                if (!hasEntry || hasBothEntries) {
                    throw WearProtocolException("${action.wire} requires exactly one of entry_id or entry_client_ref")
                }
                if (quickActivityId != null) throw WearProtocolException("quick_activity_id is not valid for ${action.wire}")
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
        if (action != WearActionType.START && action != WearActionType.ASSIGN && projectId != null) {
            throw WearProtocolException("project_id is only valid for start and assign")
        }
        if (action != WearActionType.START && tagId != null) {
            throw WearProtocolException("tag_id is only valid for start")
        }
        if (action != WearActionType.ASSIGN && (clearProject != null || addTagId != null || removeTagId != null)) {
            throw WearProtocolException("clear_project / add_tag_id / remove_tag_id are only valid for assign")
        }
        if (action != WearActionType.TITLE && action != WearActionType.NOTE && text != null) {
            throw WearProtocolException("text is only valid for title and note")
        }
        if (!action.isEdit && ifRevision != null) {
            throw WearProtocolException("if_revision is only valid for assign, title and note")
        }
        ifRevision?.let { if (it < 0L) throw WearProtocolException("if_revision must not be negative") }
        // A remote entry (server id) needs the revision the watch saw before its project or title changes.
        val remote = !entryId.isNullOrBlank()
        when (action) {
            WearActionType.ASSIGN -> {
                val ops = listOf(projectId != null, clearProject == true, addTagId != null, removeTagId != null).count { it }
                if (ops != 1 || clearProject == false) {
                    throw WearProtocolException("assign needs exactly one of project_id, clear_project:true, add_tag_id, remove_tag_id")
                }
                if (remote && (projectId != null || clearProject == true) && ifRevision == null) {
                    throw WearProtocolException("assign of a project on entry_id requires if_revision")
                }
            }
            WearActionType.TITLE, WearActionType.NOTE -> {
                val max = if (action == WearActionType.TITLE) WearSyncProtocol.MAX_TITLE_CHARS else WearSyncProtocol.MAX_NOTE_CHARS
                val t = text?.trim().orEmpty()
                if (t.isEmpty()) throw WearProtocolException("${action.wire} requires non-empty text")
                if (t.codePointCount(0, t.length) > max) throw WearProtocolException("${action.wire} text exceeds $max characters")
                if (t.any { Character.isISOControl(it) }) throw WearProtocolException("${action.wire} text must be a single line")
                if (action == WearActionType.TITLE && remote && ifRevision == null) {
                    throw WearProtocolException("title on entry_id requires if_revision")
                }
            }
            else -> Unit
        }
        for ((field, v) in listOf("project_id" to projectId, "tag_id" to tagId, "add_tag_id" to addTagId, "remove_tag_id" to removeTagId)) {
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
        clearProject?.let { put("clear_project", it) }
        addTagId?.let { put("add_tag_id", it) }
        removeTagId?.let { put("remove_tag_id", it) }
        text?.let { put("text", it) }
        ifRevision?.let { put("if_revision", it) }
        offline?.let { put("offline", it) }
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
                clearProject = json.optBooleanOrNull("clear_project"),
                addTagId = json.optStringOrNull("add_tag_id"),
                removeTagId = json.optStringOrNull("remove_tag_id"),
                text = if (json.has("text") && !json.isNull("text")) json.getString("text") else null,
                ifRevision = json.optLongOrNull("if_revision"),
                offline = json.optBooleanOrNull("offline"),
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
    /** Classification group (additive): with [revision] and [tagIds] present, a null project means «free». */
    val projectId: String? = null,
    /** Null = unknown (older server); an empty list is kept and means «no tags». */
    val tagIds: List<String>? = null,
    /** Entry revision, the base of `if_revision`. */
    val revision: Long? = null,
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
        projectId?.let { put("project_id", it) }
        tagIds?.let { put("tag_ids", JSONArray(it)) }
        revision?.let { put("revision", it) }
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
                projectId = json.optStringOrNull("project_id"),
                tagIds = if (json.has("tag_ids") && !json.isNull("tag_ids")) json.getJSONArray("tag_ids").mapStrings() else null,
                revision = json.optLongOrNull("revision"),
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
    /** What counts toward the goal (`GoalScope`); null on older servers. Never inferred from names or colors. */
    val scope: GoalScopeRef? = null,
    /** Exclusive end of the current period (epoch ms). */
    val untilMs: Long? = null,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("id", id)
        put("name", name)
        put("actual_ms", actualMs)
        put("target_ms", targetMs)
        pacing?.let { put("pacing", it) }
        period?.let { put("period", it) }
        scope?.let { put("scope", it.toJson()) }
        untilMs?.let { put("until_ms", it) }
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
            scope = json.optJSONObject("scope")?.let(GoalScopeRef::fromJson),
            untilMs = json.optLongOrNull("until_ms"),
        )
    }
}

/**
 * tracker-server `GoalScope`: `{"type":"all"}`, `{"type":"project"|"task"|"tag","id":"…"}`. Unknown or malformed
 * scopes read as null (unknown), never as «all».
 */
data class GoalScopeRef(val type: String, val id: String? = null) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("type", type)
        id?.let { put("id", it) }
    }

    companion object {
        val TYPES = setOf("all", "project", "task", "tag")

        fun fromJson(json: JSONObject): GoalScopeRef? {
            val type = json.optStringOrNull("type")?.takeIf { it in TYPES } ?: return null
            val id = json.optStringOrNull("id")
            if (type != "all" && id == null) return null
            return GoalScopeRef(type, if (type == "all") null else id)
        }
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

/** `hilo.p[i]`: `[RRGGBB without '#', short project/activity name]`. */
data class HiloColor(val rgb: String, val name: String)

/** `hilo.b[i]`: `[startMin, durMin, colorIdx]`, minutes since [DayThread.d]. */
data class HiloBlock(val startMin: Int, val durMin: Int, val colorIdx: Int)

/** `hilo.m[i]`: `[min, blockIdx]`; two marks may share a minute. */
data class HiloMark(val min: Int, val blockIdx: Int)

/**
 * «El hilo del día» (`hilo`): the account's local day as compact worked blocks and bookmark markers.
 * `d` local midnight (epoch ms), `z` IANA zone, `n` real minutes in that day (1380 / 1440 / 1500), `cut` set when
 * blocks were omitted. Indices are internal to one object: trimming rebuilds `p` and remaps `b` / `m`.
 */
data class DayThread(
    val d: Long,
    val z: String,
    val n: Int,
    val p: List<HiloColor> = emptyList(),
    val b: List<HiloBlock> = emptyList(),
    val m: List<HiloMark> = emptyList(),
    val cut: Boolean = false,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("d", d)
        put("z", z)
        put("n", n)
        put("p", JSONArray().also { a -> p.forEach { a.put(JSONArray().put(it.rgb).put(it.name)) } })
        put("b", JSONArray().also { a -> b.forEach { a.put(JSONArray().put(it.startMin).put(it.durMin).put(it.colorIdx)) } })
        put("m", JSONArray().also { a -> m.forEach { a.put(JSONArray().put(it.min).put(it.blockIdx)) } })
        put("cut", if (cut) 1 else 0)
    }

    /** Minified size as `org.json` writes it (it escapes `/`, so measure real bytes, never estimate). */
    fun wireBytes(): Int = toJson().toString().toByteArray(Charsets.UTF_8).size

    /**
     * Keeps the [keep] most valuable blocks — those with marks first, then the most recent (by end minute), then the
     * later index — in their original order, rebuilds the dictionary and indices and sets `cut`.
     */
    fun keepTop(keep: Int): DayThread {
        val marked = BooleanArray(b.size).also { arr -> m.forEach { arr[it.blockIdx] = true } }
        val ranked = b.indices.sortedWith(
            compareByDescending<Int> { marked[it] }
                .thenByDescending { b[it].startMin + b[it].durMin }
                .thenByDescending { it },
        )
        val kept = ranked.take(keep.coerceIn(0, b.size)).sorted()
        val colorMap = HashMap<Int, Int>()
        val newP = ArrayList<HiloColor>()
        val blockMap = HashMap<Int, Int>()
        val newB = kept.mapIndexed { newIdx, oldIdx ->
            val blk = b[oldIdx]
            val ci = colorMap.getOrPut(blk.colorIdx) { newP.add(p[blk.colorIdx]); newP.size - 1 }
            blockMap[oldIdx] = newIdx
            blk.copy(colorIdx = ci)
        }
        val newM = m.mapNotNull { mk -> blockMap[mk.blockIdx]?.let { mk.copy(blockIdx = it) } }
        return copy(p = newP, b = newB, m = newM, cut = true)
    }

    companion object {
        /** Strict read: any malformed tuple or dangling index drops the whole `hilo` (never mix indices). */
        fun fromJson(json: JSONObject): DayThread? = try {
            val p = json.optArray("p").let { a -> (0 until a.length()).map { i -> a.getJSONArray(i).let { HiloColor(it.getString(0), it.getString(1)) } } }
            val b = json.optArray("b").let { a -> (0 until a.length()).map { i -> a.getJSONArray(i).let { HiloBlock(it.getInt(0), it.getInt(1), it.getInt(2)) } } }
            val m = json.optArray("m").let { a -> (0 until a.length()).map { i -> a.getJSONArray(i).let { HiloMark(it.getInt(0), it.getInt(1)) } } }
            val n = json.getInt("n")
            val valid = n in 1..2880 &&
                b.all { it.colorIdx in p.indices && it.startMin >= 0 && it.durMin >= 1 } &&
                m.all { it.blockIdx in b.indices && it.min >= 0 }
            if (!valid) null else DayThread(
                d = json.getLong("d"),
                z = json.getString("z"),
                n = n,
                p = p,
                b = b,
                m = m,
                cut = json.optInt("cut", 0) != 0,
            )
        } catch (e: JSONException) {
            null
        }
    }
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
    /**
     * Capability bits ([WearSyncProtocol.CAP_EDIT_ACTIONS], [WearSyncProtocol.CAP_OFFLINE_REPLAY]); null = absent
     * (older server, or no server the bridge can forward edits to). The bridge masks it with its own support.
     */
    val wearCaps: Int? = null,
    /** «El hilo del día»; null = absent (keep the last same-day view on the watch). */
    val hilo: DayThread? = null,
    /** `client_action_id`s the server refused permanently; prevails over a transport ack in [ackedActionIds]. */
    val rejectedActionIds: List<String> = emptyList(),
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
        wearCaps?.let { put("wear_caps", it) }
        hilo?.let { put("hilo", it.toJson()) }
        if (rejectedActionIds.isNotEmpty()) put("rejected_action_ids", JSONArray(rejectedActionIds))
    }

    /** Raw encode without size enforcement. Prefer [encodeBounded] for anything sent to a watch. */
    fun encodeRaw(): ByteArray = toJson().toString().toByteArray(Charsets.UTF_8)

    /**
     * Encodes the snapshot strictly under [limitBytes] (default 4096, so at most 4095 bytes), measuring the real
     * serialized bytes after every step. Order of sacrifice:
     *  1. `hilo` alone: blocks without marks and the oldest first, dictionary and indices rebuilt, `cut = 1`; if even
     *     an empty thread does not fit, `hilo` is omitted (the watch keeps its last same-day view). Nothing operational
     *     is touched and `truncated` stays false;
     *  2. icons and long names, older acks (the newest — the current gesture — are kept), then Quick Start tags and
     *     projects, then quick activities and goals from the tail (whole objects), acks, Pomodoro, and only as a
     *     last resort trailing active timers, with `truncated = true`;
     *  3. rejections (`rejected_action_ids`) go only after every timer but the first.
     * Order is preserved; running state, ids, `client_ref`, revision and classification are never altered.
     */
    fun encodeBounded(limitBytes: Int = WearSyncProtocol.MAX_SNAPSHOT_BYTES): ByteArray {
        encodeRaw().let { if (it.size < limitBytes) return it }

        var s = this
        hilo?.let { h ->
            fitHilo(h, limitBytes)?.let { return it }
            s = copy(hilo = null)
            s.encodeRaw().let { if (it.size < limitBytes) return it }
        }

        s = s.copy(
            truncated = true,
            // elapsed_ms alone is enough for the watch; the raw clock fields are redundant.
            activeTimers = s.activeTimers.map { it.copy(name = it.name.ellipsize(32), accumulatedMs = null, runningSinceMs = null, icon = null) },
            quickActivities = s.quickActivities.map { it.copy(name = it.name.ellipsize(24), icon = null) },
            goalsSummary = s.goalsSummary.map { it.copy(name = it.name.ellipsize(24)) },
            ackedActionIds = s.ackedActionIds.takeLast(4),
            projects = s.projects.map { it.copy(name = it.name.ellipsize(24)) },
            tags = s.tags.map { it.copy(name = it.name.ellipsize(24)) },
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
                s.ackedActionIds.size > 1 -> s.copy(ackedActionIds = s.ackedActionIds.takeLast(1))
                s.pomodoro != null -> s.copy(pomodoro = null)
                s.activeTimers.size > 1 -> s.copy(activeTimers = s.activeTimers.dropLast(1))
                s.ackedActionIds.isNotEmpty() -> s.copy(ackedActionIds = emptyList())
                s.rejectedActionIds.size > 1 -> s.copy(rejectedActionIds = s.rejectedActionIds.takeLast(1))
                s.activeTimers.size == 1 && s.activeTimers[0].color != null ->
                    s.copy(activeTimers = listOf(s.activeTimers[0].copy(color = null, name = s.activeTimers[0].name.ellipsize(12))))
                else -> throw WearProtocolException("snapshot cannot fit in $limitBytes bytes")
            }
        }
    }

    /** Largest trimmed thread that keeps the whole snapshot under [limitBytes], or null when none fits. */
    private fun fitHilo(h: DayThread, limitBytes: Int): ByteArray? {
        fun attempt(keep: Int): ByteArray? =
            copy(hilo = h.keepTop(keep)).encodeRaw().takeIf { it.size < limitBytes }
        // Size grows with the number of kept blocks: binary search the largest count that fits.
        var best = attempt(0) ?: return null
        var lo = 0
        var hi = h.b.size
        while (lo < hi) {
            val mid = (lo + hi + 1) / 2
            val bytes = attempt(mid)
            if (bytes != null) {
                best = bytes
                lo = mid
            } else {
                hi = mid - 1
            }
        }
        return best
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
                wearCaps = json.optLongOrNull("wear_caps")?.takeIf { it in 0..Int.MAX_VALUE.toLong() }?.toInt(),
                hilo = json.optJSONObject("hilo")?.let(DayThread::fromJson),
                rejectedActionIds = json.optArray("rejected_action_ids").mapStrings(),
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

internal fun JSONObject.optBooleanOrNull(key: String): Boolean? =
    if (!has(key) || isNull(key)) null else getBoolean(key)

internal fun JSONObject.optArray(key: String): JSONArray =
    if (!has(key) || isNull(key)) JSONArray() else getJSONArray(key)

internal inline fun <T> JSONArray.mapObjects(transform: (JSONObject) -> T): List<T> =
    (0 until length()).map { transform(getJSONObject(it)) }

internal fun JSONArray.mapStrings(): List<String> =
    (0 until length()).mapNotNull { i -> if (isNull(i)) null else getString(i) }

internal fun String.ellipsize(maxChars: Int): String {
    if (length <= maxChars) return this
    var head = take(maxChars - 1)
    // Never split a surrogate pair (an emoji would turn into '?' on the wire).
    if (head.isNotEmpty() && Character.isHighSurrogate(head.last())) head = head.dropLast(1)
    return head.trimEnd() + "…"
}
