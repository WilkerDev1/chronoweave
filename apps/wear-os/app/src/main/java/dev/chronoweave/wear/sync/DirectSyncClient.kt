package dev.chronoweave.wear.sync

import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL

/** The tracker-server calls [SyncEngine] makes (an interface so the sync paths are unit-testable). */
interface WearServerApi : PomodoroApi {
    fun exchangePairCode(baseUrl: String, code: String): PairExchangeResponseDto
    fun fetchSnapshot(baseUrl: String, token: String): DirectSyncClient.Result
    fun postAction(baseUrl: String, token: String, action: ActionRequestDto): DirectSyncClient.Result
    fun refresh(baseUrl: String, refreshToken: String): PairExchangeResponseDto?
}

/**
 * Zero-dependency HTTP client (plain [HttpURLConnection]) for the Rust `tracker-server`.
 * Blocking: always call from `Dispatchers.IO`. One request per user action, no keep-alive pools, no polling.
 */
class DirectSyncClient(
    private val connectTimeoutMs: Int = 6_000,
    private val readTimeoutMs: Int = 8_000,
) : WearServerApi {
    sealed interface Result {
        data class Ok(val code: Int, val body: String) : Result
        data class HttpError(val code: Int, val body: String) : Result
        data class NetworkError(val cause: IOException) : Result
    }

    class PairingException(val kind: Kind, message: String, val httpCode: Int? = null) : Exception(message) {
        enum class Kind { INVALID_OR_EXPIRED, NETWORK, SERVER }
    }

    override fun exchangePairCode(baseUrl: String, code: String): PairExchangeResponseDto {
        val body = WireJson.encodeToString(PairExchangeRequestDto.serializer(), PairExchangeRequestDto(code))
        return when (val r = request("POST", "$baseUrl${WearProtocol.HTTP_PAIR_EXCHANGE}", null, body)) {
            is Result.Ok -> runCatching { WireJson.decodeFromString(PairExchangeResponseDto.serializer(), r.body) }
                .getOrElse { throw PairingException(PairingException.Kind.SERVER, "invalid response") }
            is Result.HttpError -> when (r.code) {
                400, 401, 403, 404, 409, 410, 422 -> throw PairingException(PairingException.Kind.INVALID_OR_EXPIRED, "HTTP ${r.code}", r.code)
                else -> throw PairingException(PairingException.Kind.SERVER, "HTTP ${r.code}", r.code)
            }
            is Result.NetworkError -> throw PairingException(PairingException.Kind.NETWORK, r.cause.message ?: "network")
        }
    }

    override fun fetchSnapshot(baseUrl: String, token: String): Result =
        request("GET", "$baseUrl${WearProtocol.HTTP_SNAPSHOT}", token, null)

    /** `Idempotency-Key: <client_action_id>` lets the server deduplicate retries and phone/watch double delivery. */
    override fun postAction(baseUrl: String, token: String, action: ActionRequestDto): Result =
        request(
            "POST", "$baseUrl${WearProtocol.HTTP_ACTION}", token,
            WireJson.encodeToString(ActionRequestDto.serializer(), action),
            idempotencyKey = action.clientActionId,
        )

    override fun getPomodoro(baseUrl: String, token: String): Result =
        request("GET", "$baseUrl${WearProtocol.HTTP_POMODORO}", token, null)

    override fun postPomodoro(baseUrl: String, token: String, path: String, body: String, idempotencyKey: String?): Result =
        request("POST", "$baseUrl$path", token, body, idempotencyKey)

    override fun refresh(baseUrl: String, refreshToken: String): PairExchangeResponseDto? {
        val body = WireJson.encodeToString(RefreshRequestDto.serializer(), RefreshRequestDto(refreshToken))
        val r = request("POST", "$baseUrl${WearProtocol.HTTP_REFRESH}", null, body)
        return (r as? Result.Ok)?.let { runCatching { WireJson.decodeFromString(PairExchangeResponseDto.serializer(), it.body) }.getOrNull() }
    }

    private fun request(method: String, url: String, token: String?, body: String?, idempotencyKey: String? = null): Result {
        var conn: HttpURLConnection? = null
        return try {
            conn = (URL(url).openConnection() as HttpURLConnection).apply {
                requestMethod = method
                connectTimeout = connectTimeoutMs
                readTimeout = readTimeoutMs
                useCaches = false
                setRequestProperty("Accept", "application/json")
                setRequestProperty("User-Agent", "ChronoWeave-Wear/1")
                token?.let { setRequestProperty("Authorization", "Bearer $it") }
                idempotencyKey?.let { setRequestProperty(WearProtocol.HEADER_IDEMPOTENCY_KEY, it) }
                if (body != null) {
                    doOutput = true
                    setRequestProperty("Content-Type", "application/json; charset=utf-8")
                    val bytes = body.toByteArray(Charsets.UTF_8)
                    setFixedLengthStreamingMode(bytes.size)
                    outputStream.use { it.write(bytes) }
                }
            }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
            if (code in 200..299) Result.Ok(code, text) else Result.HttpError(code, text)
        } catch (e: IOException) {
            Result.NetworkError(e)
        } finally {
            conn?.disconnect()
        }
    }

    companion object {
        fun normalizeBaseUrl(raw: String): String {
            var url = raw.trim().trimEnd('/')
            if (url.isEmpty()) return url
            if (!url.startsWith("http://") && !url.startsWith("https://")) {
                // Tailscale MagicDNS names are only served over TLS; bare LAN hosts keep plain HTTP.
                val host = url.substringBefore('/').substringBefore(':')
                url = if (host.endsWith(".ts.net")) "https://$url" else "http://$url"
            }
            return url
        }
    }
}
