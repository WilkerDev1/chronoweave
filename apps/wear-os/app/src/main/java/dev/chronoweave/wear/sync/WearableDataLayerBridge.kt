package dev.chronoweave.wear.sync

import android.content.Context
import android.net.Uri
import com.google.android.gms.wearable.CapabilityClient
import com.google.android.gms.wearable.DataItem
import com.google.android.gms.wearable.DataMapItem
import com.google.android.gms.wearable.Wearable
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Bluetooth path through the paired Android phone (Wearable Data Layer). The phone companion
 * (`apps/android-wear-bridge`) keeps its own durable queue and its own server connection, so the watch
 * radio does a single tiny BLE exchange per action.
 *
 * Paths (see [WearProtocol]):
 * - `/chronoweave/action`        watch -> phone message, body = [ActionRequestDto] JSON
 * - `/chronoweave/request_sync`  watch -> phone message, body = [RequestSyncDto] JSON
 * - `/chronoweave/snapshot`      phone -> watch DataItem, key `snapshot_json` = [SnapshotDto] JSON bytes
 * - `/chronoweave/pair_config`   phone -> watch message, body = [PairConfigDto] JSON
 */
class WearableDataLayerBridge(context: Context) {

    private val app = context.applicationContext
    private val capabilityClient by lazy { Wearable.getCapabilityClient(app) }
    private val messageClient by lazy { Wearable.getMessageClient(app) }
    private val dataClient by lazy { Wearable.getDataClient(app) }

    /** Reachable phone that runs the ChronoWeave bridge (declares [PHONE_CAPABILITY]), or null. */
    suspend fun reachablePhoneNodeId(): String? = runCatching {
        withTimeoutOrNull(2_500) {
            val info = capabilityClient.getCapability(PHONE_CAPABILITY, CapabilityClient.FILTER_REACHABLE).await()
            info.nodes.firstOrNull { it.isNearby }?.id ?: info.nodes.firstOrNull()?.id
        }
    }.getOrNull()

    suspend fun sendAction(nodeId: String, action: ActionRequestDto): Boolean = runCatching {
        val bytes = action.encode()
        if (bytes.size >= WearProtocol.MAX_ACTION_BYTES) return@runCatching false
        withTimeoutOrNull(4_000) { messageClient.sendMessage(nodeId, WearProtocol.PATH_ACTION, bytes).await() } != null
    }.getOrDefault(false)

    /** Asks the phone to flush its queue and push the freshest snapshot. */
    suspend fun requestSync(nodeId: String, reason: String? = null): Boolean = runCatching {
        val body = WireJson.encodeToString(RequestSyncDto.serializer(), RequestSyncDto(reason, System.currentTimeMillis()))
        withTimeoutOrNull(4_000) {
            messageClient.sendMessage(nodeId, WearProtocol.PATH_REQUEST_SYNC, body.toByteArray(Charsets.UTF_8)).await()
        } != null
    }.getOrDefault(false)

    /** Last snapshot the phone published as a DataItem (available even if the phone is now out of range). */
    suspend fun latestPublishedSnapshot(): SnapshotDto? = runCatching {
        val uri = Uri.Builder().scheme("wear").path(WearProtocol.PATH_SNAPSHOT).build()
        val buffer = dataClient.getDataItems(uri, com.google.android.gms.wearable.DataClient.FILTER_LITERAL).await()
        try {
            buffer.firstOrNull()?.let { parseSnapshotItem(it.freeze()) }
        } finally {
            buffer.release()
        }
    }.getOrNull()

    companion object {
        const val PHONE_CAPABILITY = WearProtocol.CAPABILITY_PHONE_APP

        /** Reads `snapshot_json` (bytes), tolerating a string value or a raw-JSON DataItem body. */
        fun parseSnapshotItem(item: DataItem): SnapshotDto? {
            val map = runCatching { DataMapItem.fromDataItem(item).dataMap }.getOrNull()
            val bytes = map?.let { m ->
                runCatching { m.getByteArray(WearProtocol.DATA_KEY_SNAPSHOT_JSON) }.getOrNull()
                    ?: runCatching { m.getString(WearProtocol.DATA_KEY_SNAPSHOT_JSON) }.getOrNull()?.toByteArray(Charsets.UTF_8)
            }
            return parseSnapshotBytes(bytes) ?: if (map == null) parseSnapshotBytes(item.data) else null
        }
    }
}
