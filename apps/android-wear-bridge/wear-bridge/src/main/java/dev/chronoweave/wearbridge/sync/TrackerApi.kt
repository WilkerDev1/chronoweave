package dev.chronoweave.wearbridge.sync

import dev.chronoweave.wearbridge.protocol.WearAction
import dev.chronoweave.wearbridge.protocol.WearSyncProtocol
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.URI
import java.net.URISyntaxException
import java.net.URL

/** Server base URL + bearer token the phone uses on the watch's behalf. */
class PhoneSyncCredentials(val serverUrl: String, val accessToken: String) {
    override fun toString(): String = "PhoneSyncCredentials(serverUrl=$serverUrl, accessToken=<redacted>)"
}

/**
 * Validates and normalises a `tracker-server` base URL. Plain `http` is accepted only for
 * loopback / private-LAN / `.local` hosts (self-hosted at home); anything reachable over the
 * public internet must be `https` so the bearer token is never sent in clear text.
 */
object ServerUrlPolicy {
    fun normalize(raw: String): String {
        val trimmed = raw.trim().trimEnd('/')
        val uri = try {
            URI(trimmed)
        } catch (e: URISyntaxException) {
            throw IllegalArgumentException("server URL is not a valid URI", e)
        }
        val scheme = uri.scheme?.lowercase() ?: throw IllegalArgumentException("server URL needs http(s)://")
        val host = uri.host?.lowercase()?.trim('[', ']') ?: throw IllegalArgumentException("server URL needs a host")
        require(uri.rawUserInfo == null) { "server URL must not embed credentials" }
        require(uri.rawQuery == null && uri.rawFragment == null) { "server URL must not have a query or fragment" }
        when (scheme) {
            "https" -> Unit
            "http" -> require(isPrivateHost(host)) { "http:// is only allowed for LAN/loopback hosts; use https://" }
            else -> throw IllegalArgumentException("unsupported scheme '$scheme'")
        }
        val port = if (uri.port == -1) "" else ":${uri.port}"
        val path = (uri.rawPath ?: "").trimEnd('/')
        val hostPart = if (host.contains(':')) "[$host]" else host
        return "$scheme://$hostPart$port$path"
    }

    fun isPrivateHost(host: String): Boolean {
        val h = host.trim('[', ']').lowercase()
        if (h == "localhost" || h.endsWith(".local") || h.endsWith(".lan") || h.endsWith(".home.arpa")) return true
        val ipv4 = Regex("^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$").matchEntire(h)
        if (ipv4 != null) {
            val o = ipv4.groupValues.drop(1).map { it.toInt() }
            if (o.any { it > 255 }) return false
            return o[0] == 127 || o[0] == 10 ||
                (o[0] == 192 && o[1] == 168) ||
                (o[0] == 172 && o[1] in 16..31) ||
                (o[0] == 100 && o[1] in 64..127) || // CGNAT / Tailscale
                (o[0] == 169 && o[1] == 254)
        }
        if (h.contains(':')) {
            // IPv6 literal: loopback, unique-local fc00::/7, link-local fe80::/10. No DNS lookup.
            return try {
                val addr = InetAddress.getByName(h)
                addr.isLoopbackAddress || addr.isLinkLocalAddress || addr.isSiteLocalAddress ||
                    (addr.address[0].toInt() and 0xFE) == 0xFC
            } catch (e: Exception) {
                false
            }
        }
        return false
    }
}

/** Outcome of one HTTP call to `tracker-server`. */
sealed class ApiResult {
    data class Success(val code: Int, val body: String) : ApiResult()
    data class HttpError(val code: Int, val body: String) : ApiResult()
    data class NetworkError(val error: IOException) : ApiResult()

    /** Worth retrying later with the same `client_action_id`. */
    val isRetryable: Boolean
        get() = when (this) {
            is Success -> false
            is NetworkError -> true
            is HttpError -> code == 408 || code == 425 || code == 429 || code >= 500 || isAuthError
        }

    /**
     * The server does not know the action at all (it predates it): older `tracker-server` builds fail to deserialize
     * an unknown `"action"` with HTTP 400 (`unknown variant ...`); a 422 counts only when it names an unknown
     * variant/action, since current servers use 422 for ordinary validation of a known action.
     */
    val isUnsupportedAction: Boolean
        get() {
            if (this !is HttpError) return false
            val text = body.lowercase()
            val namesUnknown = "unknown variant" in text || "unknown action" in text || "unsupported action" in text
            return code == 400 || (code == 422 && namesUnknown)
        }

    /** Token missing/expired/revoked: keep actions queued until new credentials are saved. */
    val isAuthError: Boolean
        get() = this is HttpError && (code == 401 || code == 403)
}

/** The two `tracker-server` endpoints the bridge needs. */
interface TrackerApi {
    /** `POST /api/v1/wear/action` with `Idempotency-Key: <client_action_id>`. */
    fun postAction(action: WearAction): ApiResult

    /** `GET /api/v1/wear/snapshot`. */
    fun fetchSnapshot(): ApiResult

    /**
     * `GET /api/v1/pomodoro` (`{"session": ...}`). Optional: null means "not supported by this client";
     * a 404/405 means the server predates guided Pomodoro.
     */
    fun fetchPomodoro(): ApiResult? = null
}

/** Dependency-free [TrackerApi] on [HttpURLConnection]; call off the main thread. */
class HttpTrackerApiClient(
    private val credentials: PhoneSyncCredentials,
    private val connectTimeoutMs: Int = 5_000,
    private val readTimeoutMs: Int = 10_000,
    private val userAgent: String = "ChronoWeave-WearBridge/1",
) : TrackerApi {

    override fun postAction(action: WearAction): ApiResult =
        execute("POST", WearSyncProtocol.HTTP_ACTION, action.toJson().toString(), action.clientActionId)

    override fun fetchSnapshot(): ApiResult = execute("GET", WearSyncProtocol.HTTP_SNAPSHOT, null, null)

    override fun fetchPomodoro(): ApiResult = execute("GET", WearSyncProtocol.HTTP_POMODORO, null, null)

    private fun execute(method: String, path: String, body: String?, idempotencyKey: String?): ApiResult {
        val conn = try {
            URL(credentials.serverUrl + path).openConnection() as HttpURLConnection
        } catch (e: IOException) {
            return ApiResult.NetworkError(e)
        }
        return try {
            conn.requestMethod = method
            conn.connectTimeout = connectTimeoutMs
            conn.readTimeout = readTimeoutMs
            conn.instanceFollowRedirects = false // never replay the bearer token to another origin
            conn.useCaches = false
            conn.setRequestProperty("Authorization", "Bearer ${credentials.accessToken}")
            conn.setRequestProperty("Accept", "application/json")
            conn.setRequestProperty("User-Agent", userAgent)
            idempotencyKey?.let { conn.setRequestProperty(WearSyncProtocol.HEADER_IDEMPOTENCY_KEY, it) }
            if (body != null) {
                val bytes = body.toByteArray(Charsets.UTF_8)
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
                conn.setFixedLengthStreamingMode(bytes.size)
                conn.outputStream.use { it.write(bytes) }
            }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.use { readCapped(it) } ?: ""
            if (code in 200..299) ApiResult.Success(code, text) else ApiResult.HttpError(code, text)
        } catch (e: IOException) {
            ApiResult.NetworkError(e)
        } finally {
            conn.disconnect()
        }
    }

    private fun readCapped(input: InputStream): String {
        val out = java.io.ByteArrayOutputStream()
        val buf = ByteArray(8 * 1024)
        while (true) {
            val n = input.read(buf)
            if (n < 0) break
            out.write(buf, 0, n)
            if (out.size() > MAX_RESPONSE_BYTES) throw IOException("response exceeds $MAX_RESPONSE_BYTES bytes")
        }
        return out.toString("UTF-8")
    }

    companion object {
        const val MAX_RESPONSE_BYTES = 256 * 1024
    }
}
