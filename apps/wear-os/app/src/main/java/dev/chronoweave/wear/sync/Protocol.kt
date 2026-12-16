@file:OptIn(ExperimentalSerializationApi::class)

package dev.chronoweave.wear.sync

import dev.chronoweave.wear.data.DraftKind
import dev.chronoweave.wear.data.EntryText
import dev.chronoweave.wear.data.FREE_TIMER_COLOR_HEX
import dev.chronoweave.wear.data.GoalPeriod
import dev.chronoweave.wear.data.GoalScopeType
import dev.chronoweave.wear.data.Pacing
import dev.chronoweave.wear.data.PendingWearAction
import dev.chronoweave.wear.data.PomodoroPhase
import dev.chronoweave.wear.data.WearPomodoro
import dev.chronoweave.wear.data.TimerState
import dev.chronoweave.wear.data.WearActionType
import dev.chronoweave.wear.data.WearDay
import dev.chronoweave.wear.data.WearDayBlock
import dev.chronoweave.wear.data.WearDayMark
import dev.chronoweave.wear.data.WearDayTint
import dev.chronoweave.wear.data.WearGoalScope
import dev.chronoweave.wear.data.WearGoalSummary
import dev.chronoweave.wear.data.WearProject
import dev.chronoweave.wear.data.WearTag
import dev.chronoweave.wear.data.WearQuickActivity
import dev.chronoweave.wear.data.WearTimer
import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNames
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long

/**
 * Canonical Wear wire contract, shared byte-for-byte with the Rust `tracker-server`
 * (`/api/v1/wear/...`) and the phone bridge (`apps/android-wear-bridge/.../WearSyncProtocol.kt`).
 * snake_case JSON; unknown keys are ignored and every optional field may be omitted.
 *
 * | Path / endpoint                         | Transport          | Payload                         |
 * |-----------------------------------------|--------------------|---------------------------------|
 * | `/chronoweave/snapshot`                 | DataItem (phone->) | [SnapshotDto], `< 4096` bytes   |
 * | `/chronoweave/action`                   | Message (->phone)  | [ActionRequestDto]              |
 * | `/chronoweave/request_sync`             | Message (->phone)  | `{reason?, client_ts_ms?}`      |
 * | `/chronoweave/pair_config`              | Message (phone->)  | [PairConfigDto]                 |
 * | `GET  /api/v1/wear/snapshot`            | HTTP               | [SnapshotDto]                   |
 * | `POST /api/v1/wear/action`              | HTTP + Idempotency-Key | [ActionRequestDto] -> snapshot |
 * | `POST /api/v1/auth/wear-pair/exchange`  | HTTP               | `{"code":"123456"}` -> tokens   |
 */
object WearProtocol {
    const val PROTOCOL_VERSION = 1

    const val PATH_SNAPSHOT = "/chronoweave/snapshot"
    const val PATH_ACTION = "/chronoweave/action"
    const val PATH_REQUEST_SYNC = "/chronoweave/request_sync"
    const val PATH_PAIR_CONFIG = "/chronoweave/pair_config"

    /** DataMap key of the snapshot DataItem (UTF-8 JSON bytes). */
    const val DATA_KEY_SNAPSHOT_JSON = "snapshot_json"

    /** Capability advertised by the phone bridge (we look for it). */
    const val CAPABILITY_PHONE_APP = "chronoweave_phone_app"

    /** Capability advertised by this watch app (declared in `res/values/wear.xml`). */
    const val CAPABILITY_WATCH_APP = "chronoweave_wear_app"

    const val HTTP_ACTION = "/api/v1/wear/action"
    const val HTTP_SNAPSHOT = "/api/v1/wear/snapshot"
    const val HTTP_PAIR_EXCHANGE = "/api/v1/auth/wear-pair/exchange"
    const val HTTP_REFRESH = "/api/v1/auth/refresh"
    const val HEADER_IDEMPOTENCY_KEY = "Idempotency-Key"

    /** Guided Pomodoro (newer servers; a 404 switches the watch to its local countdown linked to a normal timer). */
    const val HTTP_POMODORO = "/api/v1/pomodoro"
    const val HTTP_POMODORO_START = "/api/v1/pomodoro/start"
    const val HTTP_POMODORO_BREAK = "/api/v1/pomodoro/break"
    const val HTTP_POMODORO_SKIP = "/api/v1/pomodoro/skip"
    const val HTTP_POMODORO_RESET = "/api/v1/pomodoro/reset"

    const val MAX_SNAPSHOT_BYTES = 4096
    /** The phone bridge drops action messages at or above this size. */
    const val MAX_ACTION_BYTES = 1024
    const val MAX_PAIR_CONFIG_BYTES = 2048
    const val MAX_ADJUST_DELTA_SECS = 24L * 60L * 60L
    const val MAX_FOCUS_TARGET_SECS = 24L * 60L * 60L
    const val MAX_ENTRY_CLIENT_REF_CHARS = 128

    /** A plain `client_ts_ms` is only honoured for 10 min by the server: retained gestures ask for a replay before that. */
    const val OFFLINE_MARK_AGE_MS = 5L * 60_000L
    /** Oldest replay the server accepts (its receipt retention). */
    const val MAX_OFFLINE_AGE_MS = 30L * 24L * 60L * 60_000L

    // Same rule as the phone bridge: the spec examples use ids as short as `a1`.
    private val CLIENT_ACTION_ID = Regex("^[A-Za-z0-9_-]{1,64}$")
    private val SIX_DIGITS = Regex("^[0-9]{6}$")

    fun isValidClientActionId(id: String): Boolean = CLIENT_ACTION_ID.matches(id)
    fun isSixDigitCode(code: String): Boolean = SIX_DIGITS.matches(code)

    /**
     * True when a permanent 4xx means "this receiver does not know the action at all" (a server or phone bridge that
     * predates it) rather than "this particular action is invalid". Older `tracker-server` builds reject an unknown
     * `"action"` while deserializing the body: HTTP 400 (`unknown variant ...`). A current server validates a known
     * action with 404 / 409 / 422 instead, so only a 400, or a 422 that names an unknown variant/action, counts.
     */
    fun isUnsupportedActionRejection(code: Int, body: String?): Boolean {
        val text = body.orEmpty().lowercase()
        val namesUnknown = "unknown variant" in text || "unknown action" in text || "unsupported action" in text
        return code == 400 || (code == 422 && namesUnknown)
    }
}

val WireJson = Json {
    ignoreUnknownKeys = true
    explicitNulls = false
    encodeDefaults = true
    coerceInputValues = true
}

private const val DEFAULT_TIMER_COLOR = "#FFAF91"
private const val DEFAULT_FAVORITE_COLOR = "#A5D3B7"
/** One active (running or paused) timer. `elapsed_ms` is exact as of the snapshot's `server_time_ms`. */
@Serializable
data class TimerDto(
    /** `id` is the server's earlier compact shape. */
    @SerialName("entry_id") @JsonNames("id") val entryId: String,
    @JsonNames("title") val name: String = "",
    @JsonNames("color_hex") val color: String? = null,
    /** "running" | "paused"; inferred from `running_since_ms` when absent. */
    val state: String? = null,
    @SerialName("elapsed_ms") val elapsedMs: Long? = null,
    @SerialName("accumulated_ms") val accumulatedMs: Long? = null,
    @SerialName("running_since_ms") val runningSinceMs: Long? = null,
    @SerialName("quick_activity_id") val quickActivityId: String? = null,
    /** client_action_id of the watch START that created this entry, if any. */
    @SerialName("client_ref") val clientRef: String? = null,
    /** Optional extension; the canonical snapshot does not require it. */
    @SerialName("focus_target_secs") val focusTargetSecs: Long? = null,
    /** Optional emoji of the entry's activity (falls back to the favorite's icon, then the color dot). */
    val icon: String? = null,
    /** With [tagIds] and [revision] present, an omitted project means "no project"; without them the scope is unknown. */
    @SerialName("project_id") val projectId: String? = null,
    @SerialName("tag_ids") val tagIds: List<String>? = null,
    val revision: Long? = null,
) {
    val isRunning: Boolean
        get() = state?.equals("running", ignoreCase = true) ?: (runningSinceMs != null)
}

@Serializable
data class QuickActivityDto(
    val id: String,
    @JsonNames("title") val name: String = "",
    @JsonNames("color_hex") val color: String? = null,
    val icon: String? = null,
)

/** A project offered by "Por proyecto" (`projects[]`, newer servers only). */
@Serializable
data class ProjectDto(
    val id: String,
    @JsonNames("title") val name: String = "",
    @JsonNames("color_hex") val color: String? = null,
    val icon: String? = null,
)

/** A tag offered by "Por etiqueta" (`tags[]`, newer servers only). */
@Serializable
data class TagDto(
    val id: String,
    @JsonNames("title") val name: String = "",
    @JsonNames("color_hex") val color: String? = null,
    val icon: String? = null,
)

@Serializable
data class GoalDto(
    val id: String,
    @JsonNames("title") val name: String = "",
    /** `progress_ms` is the legacy bridge key. */
    @SerialName("actual_ms") @JsonNames("progress_ms") val actualMs: Long = 0L,
    @SerialName("target_ms") val targetMs: Long = 0L,
    /** "on_track" | "ahead" | "behind" | "met" */
    val pacing: String? = null,
    /** `"day"` | `"week"` | `"month"` | `"custom"`; may be absent (older servers). See [parseGoalPeriod]. */
    val period: String? = null,
    /** Optional extensions (not part of the canonical server payload). */
    @JsonNames("color_hex") val color: String? = null,
    @SerialName("activity_ids") val activityIds: List<String> = emptyList(),
    /** Server `GoalScope`: `{"type":"all"}` or `{"type":"project|tag|task","id":"…"}`. */
    val scope: GoalScopeDto? = null,
    /** Exclusive end of the account's current period. */
    @SerialName("until_ms") val untilMs: Long? = null,
)

@Serializable
data class GoalScopeDto(val type: String = "", val id: String? = null) {
    fun toModel(): WearGoalScope? {
        val t = GoalScopeType.parse(type) ?: return null
        if (t != GoalScopeType.ALL && id.isNullOrBlank()) return null
        return WearGoalScope(t, id.takeIf { t != GoalScopeType.ALL })
    }
}

@Serializable
data class SnapshotDto(
    val v: Int = WearProtocol.PROTOCOL_VERSION,
    @SerialName("server_time_ms") val serverTimeMs: Long = 0L,
    @SerialName("today_total_ms") val todayTotalMs: Long = 0L,
    @SerialName("daily_goal_target_ms") val dailyGoalTargetMs: Long? = null,
    @SerialName("active_timers") val activeTimers: List<TimerDto> = emptyList(),
    @SerialName("quick_activities") val quickActivities: List<QuickActivityDto> = emptyList(),
    @SerialName("goals_summary") val goalsSummary: List<GoalDto> = emptyList(),
    /** Projects for "Por proyecto". Null = omitted (older server / trimmed by the phone): the watch keeps its copy. */
    val projects: List<ProjectDto>? = null,
    /** Tags for "Por etiqueta". Null = omitted: the watch keeps its copy. */
    val tags: List<TagDto>? = null,
    /** client_action_ids the phone (or server) has taken responsibility for; they leave the watch queue. */
    @SerialName("acked_action_ids") val ackedActionIds: List<String> = emptyList(),
    /** True when the phone could not reach the server and served its cached copy. */
    val stale: Boolean = false,
    /** Actions still sitting in the phone's offline queue. `phone_pending_actions` is the legacy key. */
    @SerialName("pending_phone_actions") @JsonNames("phone_pending_actions") val pendingPhoneActions: Int = 0,
    val truncated: Boolean = false,
    /** Optional OLED accent from the web personalization (`#RRGGBB`); validated by `OledAccent` on the watch. */
    @SerialName("accent_dark_hex") val accentDarkHex: String? = null,
    /** Optional guided Pomodoro summary (newer servers or a phone bridge that fetched `/api/v1/pomodoro`). */
    val pomodoro: PomodoroDto? = null,
    /** Bits of [dev.chronoweave.wear.data.WearCaps]; absent = classic contract (drafts stay on the watch). */
    @SerialName("wear_caps") val wearCaps: Int? = null,
    /** «El Hilo del día»; kept raw so a malformed one never costs the rest of the snapshot. See [parseHilo]. */
    val hilo: JsonElement? = null,
    /** Permanent refusals, told apart from transport acks: a rejection always prevails over an ack. */
    @SerialName("rejected_action_ids") val rejectedActionIds: List<String> = emptyList(),
)

/**
 * Pomodoro session on the wire: the compact snapshot shape (`due_at_ms`) and the server's full
 * `PomodoroSession` (`due_at` RFC 3339) are both accepted.
 */
@Serializable
data class PomodoroDto(
    val phase: String = "idle",
    @SerialName("cycle_index") val cycleIndex: Int = 1,
    @SerialName("cycles_per_long_break") val cyclesPerLongBreak: Int = 4,
    @SerialName("focus_seconds") @JsonNames("focus_secs") val focusSeconds: Long = 0L,
    @SerialName("short_seconds") @JsonNames("short_secs") val shortSeconds: Long = 300L,
    @SerialName("long_seconds") @JsonNames("long_secs") val longSeconds: Long = 1200L,
    @SerialName("entry_id") val entryId: String? = null,
    @SerialName("block_id") val blockId: String? = null,
    @SerialName("due_at_ms") val dueAtMs: Long? = null,
    @SerialName("due_at") val dueAt: String? = null,
    val paused: Boolean = false,
    @SerialName("remaining_seconds") val remainingSeconds: Long? = null,
) {
    val dueAtServerMs: Long?
        get() = dueAtMs ?: dueAt?.let { runCatching { java.time.OffsetDateTime.parse(it).toInstant().toEpochMilli() }.getOrNull() }
}

/** `GET /api/v1/pomodoro` and the break / skip transitions: `{"session": {...} | null}`. */
@Serializable
data class PomodoroStateResponseDto(val session: PomodoroDto? = null)

/**
 * `POST /api/v1/pomodoro/start`. The focus block is a normal timer started from [quickActivityId]; with it omitted
 * the server starts an unfiltered block (no activity, no project).
 */
@Serializable
data class PomodoroStartRequestDto(
    @SerialName("block_id") val blockId: String,
    @SerialName("focus_seconds") val focusSeconds: Long,
    @SerialName("short_seconds") val shortSeconds: Long,
    @SerialName("long_seconds") val longSeconds: Long,
    @SerialName("quick_activity_id") val quickActivityId: String? = null,
    /** Never stop the user's other clocks from the wrist. */
    val exclusive: Boolean = false,
)

/** Converts a server session to the wrist model (null for an unknown phase or zero focus). */
fun PomodoroDto.toModel(skewMs: Long, localNow: Long, activityId: String? = null): WearPomodoro? {
    val p = PomodoroPhase.parse(phase) ?: return null
    if (focusSeconds <= 0L) return null
    val cycles = cyclesPerLongBreak.coerceIn(1, 12)
    val due = dueAtServerMs?.plus(skewMs)
    return WearPomodoro(
        phase = p,
        cycleIndex = cycleIndex.coerceIn(1, cycles),
        cyclesPerLongBreak = cycles,
        focusMs = focusSeconds * 1000L,
        shortMs = shortSeconds.coerceAtLeast(1L) * 1000L,
        longMs = longSeconds.coerceAtLeast(1L) * 1000L,
        entryId = entryId,
        blockId = blockId,
        dueAtEpochMs = due,
        paused = paused,
        remainingMs = remainingSeconds?.coerceAtLeast(0L)?.times(1000L)
            ?: due?.let { (it - localNow).coerceAtLeast(0L) }
            ?: focusSeconds * 1000L,
        local = false,
        activityId = activityId,
    )
}

fun parsePomodoroState(body: String): PomodoroDto? =
    runCatching { WireJson.decodeFromString(PomodoroStateResponseDto.serializer(), body).session }.getOrNull()

/** `409` from `POST /api/v1/pomodoro/start`: `{"error":{"code":"conflict","current":{...session}}}`. */
@Serializable
data class PomodoroConflictDto(val error: Body? = null) {
    @Serializable
    data class Body(val code: String? = null, val current: PomodoroDto? = null)
}

/** The account's already-running session carried by a start `409`, or null when the body has none. */
fun parsePomodoroConflict(body: String): PomodoroDto? =
    runCatching { WireJson.decodeFromString(PomodoroConflictDto.serializer(), body).error?.current }.getOrNull()

@Serializable
data class ActionRequestDto(
    @SerialName("client_action_id") val clientActionId: String,
    /** "start" | "pause" | "resume" | "stop" | "adjust" | "bookmark" | "assign" | "title" | "note" */
    val action: String,
    @SerialName("quick_activity_id") val quickActivityId: String? = null,
    /** START from a project (Por proyecto). */
    @SerialName("project_id") val projectId: String? = null,
    /** START from a tag (Por etiqueta). */
    @SerialName("tag_id") val tagId: String? = null,
    @SerialName("entry_id") val entryId: String? = null,
    /** Set instead of [entryId] while the entry only exists on the watch: the START's client_action_id. */
    @SerialName("entry_client_ref") val entryClientRef: String? = null,
    @SerialName("adjust_delta_secs") val adjustDeltaSecs: Long? = null,
    @SerialName("focus_target_secs") val focusTargetSecs: Long? = null,
    @SerialName("client_ts_ms") val clientTsMs: Long,
    /** ASSIGN: exactly one of `project_id`, `clear_project`, `add_tag_id`, `remove_tag_id`. */
    @SerialName("clear_project") val clearProject: Boolean? = null,
    @SerialName("add_tag_id") val addTagId: String? = null,
    @SerialName("remove_tag_id") val removeTagId: String? = null,
    /** TITLE / NOTE: one line, 1..80 / 1..240 characters. Private: never logged. */
    val text: String? = null,
    /** Revision the user saw; required for a title or project change addressed by [entryId]. */
    @SerialName("if_revision") val ifRevision: Long? = null,
    /** A retained gesture: the server keeps its original [clientTsMs] (needs `wear_caps` bit 1). */
    val offline: Boolean? = null,
) {
    /** Never log the transcribed text. */
    override fun toString(): String = "ActionRequestDto(id=$clientActionId, action=$action, ts=$clientTsMs, offline=$offline)"

    /**
     * Mirrors the phone bridge's `WearAction.validate()`. An action that fails here would be dropped by
     * the phone without an ack (and resent forever), so the watch discards it instead of sending it.
     */
    fun validationError(): String? {
        if (!WearProtocol.isValidClientActionId(clientActionId)) return "client_action_id"
        if (clientTsMs <= 0L) return "client_ts_ms"
        val hasEntry = !entryId.isNullOrBlank() || !entryClientRef.isNullOrBlank()
        val bothEntries = !entryId.isNullOrBlank() && !entryClientRef.isNullOrBlank()
        when (action) {
            // Every target is optional: none at all starts an unfiltered free timer.
            "start" -> Unit
            "pause", "resume", "stop" -> if (!hasEntry) return "entry"
            "adjust" -> {
                if (!hasEntry) return "entry"
                val d = adjustDeltaSecs ?: return "adjust_delta_secs"
                if (d == 0L || kotlin.math.abs(d) > WearProtocol.MAX_ADJUST_DELTA_SECS) return "adjust_delta_secs"
            }
            // Exactly one reference (server UUID or the START's client id); no target, delta, focus or free text.
            "bookmark" -> {
                if (!hasEntry || bothEntries) return "entry"
                if (quickActivityId != null) return "quick_activity_id"
            }
            "assign" -> {
                if (!hasEntry || bothEntries) return "entry"
                if (quickActivityId != null) return "quick_activity_id"
                val targets = (if (projectId != null) 1 else 0) + (if (clearProject == true) 1 else 0) +
                    (if (addTagId != null) 1 else 0) + (if (removeTagId != null) 1 else 0)
                if (targets != 1 || clearProject == false || addTagId?.isBlank() == true || removeTagId?.isBlank() == true) return "assign"
                if ((projectId != null || clearProject == true) && entryId != null && ifRevision == null) return "if_revision"
            }
            "title", "note" -> {
                if (!hasEntry || bothEntries) return "entry"
                if (quickActivityId != null) return "quick_activity_id"
                val kind = if (action == "title") DraftKind.TITLE else DraftKind.NOTE
                if (text == null || !EntryText.isValid(kind, text)) return "text"
                if (kind == DraftKind.TITLE && entryId != null && ifRevision == null) return "if_revision"
            }
            else -> return "action"
        }
        val edit = action == "assign" || action == "title" || action == "note"
        if (action != "assign" && (clearProject != null || addTagId != null || removeTagId != null)) return "assign"
        if (text != null && action != "title" && action != "note") return "text"
        if (ifRevision != null && (!edit || ifRevision < 0L)) return "if_revision"
        if (action != "adjust" && adjustDeltaSecs != null) return "adjust_delta_secs"
        if (quickActivityId?.isBlank() == true) return "quick_activity_id"
        projectId?.let { if ((action != "start" && action != "assign") || it.isBlank()) return "project_id" }
        tagId?.let { if (action != "start" || it.isBlank()) return "tag_id" }
        focusTargetSecs?.let { if (action != "start" || it <= 0L || it > WearProtocol.MAX_FOCUS_TARGET_SECS) return "focus_target_secs" }
        entryClientRef?.let { if (it.isBlank() || it.length > WearProtocol.MAX_ENTRY_CLIENT_REF_CHARS) return "entry_client_ref" }
        if (encode().size >= WearProtocol.MAX_ACTION_BYTES) return "size"
        return null
    }

    fun encode(): ByteArray = WireJson.encodeToString(serializer(), this).toByteArray(Charsets.UTF_8)
}

@Serializable
data class RequestSyncDto(
    val reason: String? = null,
    @SerialName("client_ts_ms") val clientTsMs: Long? = null,
)

/**
 * Phone -> watch over `/chronoweave/pair_config` (a Message, never persisted by the Data Layer).
 * `kind` = "pairing_code" (six digits, exchanged at `POST /api/v1/auth/wear-pair/exchange`) or
 * "scoped_token" (a ready-to-use bearer token).
 */
@Serializable
data class PairConfigDto(
    val v: Int = WearProtocol.PROTOCOL_VERSION,
    @SerialName("server_url") val serverUrl: String,
    val kind: String,
    val credential: String,
    @SerialName("issued_at_ms") val issuedAtMs: Long,
    @SerialName("expires_at_ms") val expiresAtMs: Long,
) {
    val isPairingCode: Boolean get() = kind == KIND_PAIRING_CODE

    fun isUsable(nowMs: Long): Boolean =
        serverUrl.isNotBlank() && nowMs < expiresAtMs && expiresAtMs > issuedAtMs && when (kind) {
            KIND_PAIRING_CODE -> WearProtocol.isSixDigitCode(credential)
            KIND_SCOPED_TOKEN -> credential.length in 16..1024 && credential.none { it.isWhitespace() }
            else -> false
        }

    /** Never log the credential. */
    override fun toString(): String = "PairConfigDto(serverUrl=$serverUrl, kind=$kind, credential=<redacted>)"

    companion object {
        const val KIND_PAIRING_CODE = "pairing_code"
        const val KIND_SCOPED_TOKEN = "scoped_token"

        fun decode(bytes: ByteArray): PairConfigDto? {
            if (bytes.isEmpty() || bytes.size > WearProtocol.MAX_PAIR_CONFIG_BYTES) return null
            return runCatching { WireJson.decodeFromString(serializer(), bytes.toString(Charsets.UTF_8)) }.getOrNull()
        }
    }
}

@Serializable
data class PairExchangeRequestDto(val code: String)

@Serializable
data class PairExchangeResponseDto(
    @SerialName("access_token") val accessToken: String,
    @SerialName("refresh_token") val refreshToken: String? = null,
)

@Serializable
data class RefreshRequestDto(@SerialName("refresh_token") val refreshToken: String)

/** [offline] marks a retained gesture whose original time must survive the replay (`wear_caps` bit 1 only). */
fun PendingWearAction.toRequest(offline: Boolean = false): ActionRequestDto {
    // Watch-local entries (`local-<startClientActionId>`) have no server id yet: address them by reference.
    val local = timerId?.startsWith(LOCAL_PREFIX) == true
    val entryAddressed = type != WearActionType.START
    // Edits made on a still-local entry keep that reference even once the server id is known.
    val ref = entryRef?.takeIf { type.isEdit } ?: timerId?.takeIf { entryAddressed && local }?.removePrefix(LOCAL_PREFIX)
    return ActionRequestDto(
        clientActionId = clientActionId,
        action = type.wire,
        // A bookmark or an edit addresses only its entry: never a favorite.
        quickActivityId = quickActivityId?.takeIf { type != WearActionType.BOOKMARK && !type.isEdit },
        projectId = projectId?.takeIf { type == WearActionType.START || type == WearActionType.ASSIGN },
        tagId = tagId?.takeIf { type == WearActionType.START },
        entryId = timerId?.takeIf { entryAddressed && ref == null },
        entryClientRef = ref,
        adjustDeltaSecs = adjustDeltaSecs.takeIf { type == WearActionType.ADJUST },
        focusTargetSecs = focusTargetMs?.takeIf { type == WearActionType.START }?.let { it / 1000L }?.takeIf { it > 0L },
        clientTsMs = clientTsMs,
        clearProject = true.takeIf { type == WearActionType.ASSIGN && clearProject },
        addTagId = addTagId?.takeIf { type == WearActionType.ASSIGN },
        removeTagId = removeTagId?.takeIf { type == WearActionType.ASSIGN },
        text = text?.takeIf { type == WearActionType.TITLE || type == WearActionType.NOTE },
        ifRevision = ifRevision?.takeIf { type.isEdit && ref == null },
        offline = true.takeIf { offline },
    )
}

/** Title and project changes of a server entry must state the revision the user saw. */
val PendingWearAction.needsRevision: Boolean
    get() = entryRef == null && timerId?.startsWith(LOCAL_PREFIX) != true &&
        (type == WearActionType.TITLE || (type == WearActionType.ASSIGN && (projectId != null || clearProject)))

/** Whether [text] fits the 1024-byte action message with real-size ids (emoji and escapes weigh more than one byte). */
fun fitsActionBudget(kind: DraftKind, text: String): Boolean {
    val id = "00000000-0000-0000-0000-000000000000"
    return ActionRequestDto(
        clientActionId = id,
        action = if (kind == DraftKind.TITLE) WearActionType.TITLE.wire else WearActionType.NOTE.wire,
        entryId = id, clientTsMs = Long.MAX_VALUE, text = text, ifRevision = Int.MAX_VALUE.toLong(), offline = true,
    ).encode().size < WearProtocol.MAX_ACTION_BYTES
}

/**
 * Strict read of `hilo`: one malformed tuple or dangling index drops the whole picture, so indices of two versions
 * are never mixed. Null = absent or unusable (the watch keeps the last dated view of the same day).
 */
fun parseHilo(raw: JsonElement?, asOfMs: Long, skewMs: Long): WearDay? = runCatching {
    val o = raw?.jsonObject ?: return null
    fun tuples(key: String) = o[key]?.jsonArray?.map { it.jsonArray } ?: emptyList()
    val minutes = o.getValue("n").jsonPrimitive.int
    val tints = tuples("p").map { t ->
        val rgb = t[0].jsonPrimitive.content
        require(HILO_RGB.matches(rgb))
        WearDayTint("#" + rgb.uppercase(), t[1].jsonPrimitive.content)
    }
    val blocks = tuples("b").map { t -> WearDayBlock(t[0].jsonPrimitive.int, t[1].jsonPrimitive.int, t[2].jsonPrimitive.int) }
    val marks = tuples("m").map { t -> WearDayMark(t[0].jsonPrimitive.int, t[1].jsonPrimitive.int) }
    require(minutes in 1..2_880)
    require(blocks.all { it.startMin >= 0 && it.durMin >= 1 && it.tint in tints.indices })
    require(marks.all { it.min >= 0 && it.block in blocks.indices })
    WearDay(
        dayStartMs = o.getValue("d").jsonPrimitive.long,
        zone = o.getValue("z").jsonPrimitive.content.also { java.time.ZoneId.of(it) },
        minutes = minutes,
        tints = tints,
        blocks = blocks,
        marks = marks,
        cut = o["cut"]?.jsonPrimitive?.int?.let { it != 0 } ?: false,
        asOfMs = asOfMs,
        skewMs = skewMs,
    )
}.getOrNull()

private val HILO_RGB = Regex("^[0-9A-Fa-f]{6}$")

private const val LOCAL_PREFIX = "local-"

/**
 * Server timestamps are shifted by [skewMs] (= localNow - serverNow) so elapsed math stays drift-free.
 * `elapsed_ms` is authoritative; the raw `accumulated_ms`/`running_since_ms` clock is used only when
 * `elapsed_ms` is absent (or to keep a stable start order).
 */
fun TimerDto.toModel(serverTimeMs: Long, skewMs: Long, localNow: Long, previous: WearTimer? = null): WearTimer {
    val running = isRunning
    val elapsedAtServer: Long = (elapsedMs ?: run {
        val acc = accumulatedMs ?: 0L
        val since = runningSinceMs
        if (running && since != null && serverTimeMs > 0L) acc + (serverTimeMs - since).coerceAtLeast(0L) else acc
    }).coerceAtLeast(0L)
    // The local instant that corresponds to server_time_ms.
    val anchor = if (serverTimeMs > 0L) serverTimeMs + skewMs else localNow
    // Keep the deck order stable across syncs: reuse the known start, else estimate it once.
    val startedAt = previous?.startedAtEpochMs
        ?: runningSinceMs?.plus(skewMs)?.minus(accumulatedMs ?: 0L)
        ?: (anchor - elapsedAtServer)
    return WearTimer(
        id = entryId,
        title = name,
        colorHex = color ?: previous?.colorHex ?: DEFAULT_TIMER_COLOR,
        state = if (running) TimerState.RUNNING else TimerState.PAUSED,
        accumulatedMs = elapsedAtServer,
        runningSinceEpochMs = anchor,
        focusTargetMs = focusTargetSecs?.takeIf { it > 0L }?.times(1000L) ?: previous?.focusTargetMs,
        quickActivityId = quickActivityId,
        startedAtEpochMs = startedAt,
        clientRef = clientRef ?: previous?.clientRef,
        icon = icon ?: previous?.icon,
        // Project, tags and revision travel as one group: a partial one (trimmed packet) keeps the last known scope.
        projectId = if (tagIds != null) projectId else previous?.projectId,
        tagIds = tagIds ?: previous?.tagIds,
        revision = revision ?: previous?.revision,
        spanStartEpochMs = if (running) runningSinceMs?.plus(skewMs) ?: previous?.spanStartEpochMs else null,
    )
}

fun ProjectDto.toModel() = WearProject(id = id, name = name, colorHex = color ?: FREE_TIMER_COLOR_HEX, icon = icon)

fun TagDto.toModel() = WearTag(id = id, name = name, colorHex = color ?: FREE_TIMER_COLOR_HEX, icon = icon)

fun QuickActivityDto.toModel() = WearQuickActivity(id = id, title = name, colorHex = color ?: DEFAULT_FAVORITE_COLOR, icon = icon)

/**
 * Maps the wire `period` to a [GoalPeriod]. Accepts the canonical `day`/`week`/`month`/`custom` and the storage
 * spellings `daily`/`weekly`/`monthly` (plus `range`), case- and whitespace-insensitive. Null when absent or unknown.
 */
fun parseGoalPeriod(raw: String?): GoalPeriod? = when (raw?.trim()?.lowercase()) {
    "day", "daily", "today" -> GoalPeriod.DAY
    "week", "weekly" -> GoalPeriod.WEEK
    "month", "monthly" -> GoalPeriod.MONTH
    "custom", "range" -> GoalPeriod.CUSTOM
    else -> null
}

fun GoalDto.toModel(localNow: Long, skewMs: Long = 0L): WearGoalSummary {
    val parsed = parseGoalPeriod(period)
    return WearGoalSummary(
        id = id,
        title = name,
        period = parsed ?: GoalPeriod.DAY,
        periodKnown = parsed != null,
        elapsedMs = actualMs.coerceAtLeast(0L),
        targetMs = targetMs.coerceAtLeast(0L),
        colorHex = color,
        activityIds = activityIds,
        snapshotAtEpochMs = localNow,
        pacing = when (pacing?.lowercase()) {
            "met" -> Pacing.MET
            "ahead" -> Pacing.AHEAD
            "on_track" -> Pacing.ON_TRACK
            "behind" -> Pacing.BEHIND
            else -> null
        },
        scope = scope?.toModel(),
        untilEpochMs = untilMs?.takeIf { it > 0L }?.plus(skewMs),
    )
}

/** Accepts either a bare snapshot or `{ "snapshot": {...} }` (wrapper some action responses use). */
fun parseSnapshotEnvelope(body: String): SnapshotDto? {
    if (body.isBlank()) return null
    val obj: JsonObject = runCatching { WireJson.parseToJsonElement(body).jsonObject }.getOrNull() ?: return null
    val inner = obj["snapshot"]?.let { runCatching { it.jsonObject }.getOrNull() }
    val target = inner ?: obj.takeIf { "server_time_ms" in it || "active_timers" in it } ?: return null
    return runCatching { WireJson.decodeFromJsonElement(SnapshotDto.serializer(), target) }.getOrNull()
}

fun parseSnapshotBytes(bytes: ByteArray?): SnapshotDto? =
    bytes?.takeIf { it.isNotEmpty() }?.let { parseSnapshotEnvelope(it.toString(Charsets.UTF_8)) }
