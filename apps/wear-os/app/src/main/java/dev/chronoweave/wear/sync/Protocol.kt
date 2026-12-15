@file:OptIn(ExperimentalSerializationApi::class)

package dev.chronoweave.wear.sync

import dev.chronoweave.wear.data.GoalPeriod
import dev.chronoweave.wear.data.Pacing
import dev.chronoweave.wear.data.PendingWearAction
import dev.chronoweave.wear.data.TimerState
import dev.chronoweave.wear.data.WearActionType
import dev.chronoweave.wear.data.WearGoalSummary
import dev.chronoweave.wear.data.WearQuickActivity
import dev.chronoweave.wear.data.WearTimer
import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNames
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject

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

    const val MAX_SNAPSHOT_BYTES = 4096
    /** The phone bridge drops action messages at or above this size. */
    const val MAX_ACTION_BYTES = 1024
    const val MAX_PAIR_CONFIG_BYTES = 2048
    const val MAX_ADJUST_DELTA_SECS = 24L * 60L * 60L
    const val MAX_FOCUS_TARGET_SECS = 24L * 60L * 60L
    const val MAX_ENTRY_CLIENT_REF_CHARS = 128

    private val CLIENT_ACTION_ID = Regex("^[A-Za-z0-9_-]{8,64}$")
    private val SIX_DIGITS = Regex("^[0-9]{6}$")

    fun isValidClientActionId(id: String): Boolean = CLIENT_ACTION_ID.matches(id)
    fun isSixDigitCode(code: String): Boolean = SIX_DIGITS.matches(code)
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
)

@Serializable
data class SnapshotDto(
    val v: Int = WearProtocol.PROTOCOL_VERSION,
    @SerialName("server_time_ms") val serverTimeMs: Long = 0L,
    @SerialName("today_total_ms") val todayTotalMs: Long = 0L,
    @SerialName("daily_goal_target_ms") val dailyGoalTargetMs: Long? = null,
    @SerialName("active_timers") val activeTimers: List<TimerDto> = emptyList(),
    @SerialName("quick_activities") val quickActivities: List<QuickActivityDto> = emptyList(),
    @SerialName("goals_summary") val goalsSummary: List<GoalDto> = emptyList(),
    /** client_action_ids the phone (or server) has taken responsibility for; they leave the watch queue. */
    @SerialName("acked_action_ids") val ackedActionIds: List<String> = emptyList(),
    /** True when the phone could not reach the server and served its cached copy. */
    val stale: Boolean = false,
    /** Actions still sitting in the phone's offline queue. `phone_pending_actions` is the legacy key. */
    @SerialName("pending_phone_actions") @JsonNames("phone_pending_actions") val pendingPhoneActions: Int = 0,
    val truncated: Boolean = false,
)

@Serializable
data class ActionRequestDto(
    @SerialName("client_action_id") val clientActionId: String,
    /** "start" | "pause" | "resume" | "stop" | "adjust" */
    val action: String,
    @SerialName("quick_activity_id") val quickActivityId: String? = null,
    @SerialName("entry_id") val entryId: String? = null,
    /** Set instead of [entryId] while the entry only exists on the watch: the START's client_action_id. */
    @SerialName("entry_client_ref") val entryClientRef: String? = null,
    @SerialName("adjust_delta_secs") val adjustDeltaSecs: Long? = null,
    @SerialName("focus_target_secs") val focusTargetSecs: Long? = null,
    @SerialName("client_ts_ms") val clientTsMs: Long,
) {
    /**
     * Mirrors the phone bridge's `WearAction.validate()`. An action that fails here would be dropped by
     * the phone without an ack (and resent forever), so the watch discards it instead of sending it.
     */
    fun validationError(): String? {
        if (!WearProtocol.isValidClientActionId(clientActionId)) return "client_action_id"
        if (clientTsMs <= 0L) return "client_ts_ms"
        val hasEntry = !entryId.isNullOrBlank() || !entryClientRef.isNullOrBlank()
        when (action) {
            "start" -> if (quickActivityId.isNullOrBlank() && !hasEntry) return "start target"
            "pause", "resume", "stop" -> if (!hasEntry) return "entry"
            "adjust" -> {
                if (!hasEntry) return "entry"
                val d = adjustDeltaSecs ?: return "adjust_delta_secs"
                if (d == 0L || kotlin.math.abs(d) > WearProtocol.MAX_ADJUST_DELTA_SECS) return "adjust_delta_secs"
            }
            else -> return "action"
        }
        if (action != "adjust" && adjustDeltaSecs != null) return "adjust_delta_secs"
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

fun PendingWearAction.toRequest(): ActionRequestDto {
    // Watch-local entries (`local-<startClientActionId>`) have no server id yet: address them by reference.
    val local = timerId?.startsWith(LOCAL_PREFIX) == true
    val entryAddressed = type != WearActionType.START
    return ActionRequestDto(
        clientActionId = clientActionId,
        action = type.wire,
        quickActivityId = quickActivityId,
        entryId = timerId?.takeIf { entryAddressed && !local },
        entryClientRef = timerId?.takeIf { entryAddressed && local }?.removePrefix(LOCAL_PREFIX),
        adjustDeltaSecs = adjustDeltaSecs.takeIf { type == WearActionType.ADJUST },
        focusTargetSecs = focusTargetMs?.takeIf { type == WearActionType.START }?.let { it / 1000L }?.takeIf { it > 0L },
        clientTsMs = clientTsMs,
    )
}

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
    )
}

fun QuickActivityDto.toModel() = WearQuickActivity(id = id, title = name, colorHex = color ?: DEFAULT_FAVORITE_COLOR)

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

fun GoalDto.toModel(localNow: Long): WearGoalSummary {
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
