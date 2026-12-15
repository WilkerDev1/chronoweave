package dev.chronoweave.wear.sync

import android.util.Log
import com.google.android.gms.wearable.DataEvent
import com.google.android.gms.wearable.DataEventBuffer
import com.google.android.gms.wearable.MessageEvent
import com.google.android.gms.wearable.WearableListenerService
import dev.chronoweave.wear.graph
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Woken by Google Play services only when the phone pushes something — zero cost otherwise.
 * Callbacks run on a binder background thread, so blocking briefly for the DataStore write is safe.
 *
 * - `/chronoweave/snapshot`     DataItem (or message) with the canonical snapshot
 * - `/chronoweave/pair_config`  message with a pairing code or scoped token pushed from the phone
 */
class DataLayerListenerService : WearableListenerService() {

    override fun onDataChanged(dataEvents: DataEventBuffer) {
        val snapshots = dataEvents
            .filter { it.type == DataEvent.TYPE_CHANGED && it.dataItem.uri.path == WearProtocol.PATH_SNAPSHOT }
            .mapNotNull { WearableDataLayerBridge.parseSnapshotItem(it.dataItem.freeze()) }
        snapshots.lastOrNull()?.let(::applySnapshot)
    }

    override fun onMessageReceived(messageEvent: MessageEvent) {
        when (messageEvent.path) {
            WearProtocol.PATH_SNAPSHOT -> parseSnapshotBytes(messageEvent.data)?.let(::applySnapshot)
            WearProtocol.PATH_PAIR_CONFIG -> {
                val config = PairConfigDto.decode(messageEvent.data ?: ByteArray(0)) ?: return
                val result = runBlocking {
                    withTimeoutOrNull(PAIR_TIMEOUT_MS) { applicationContext.graph.sync.applyPairConfig(config) }
                }
                Log.i(TAG, "pair_config ${config.kind} from phone: ${result ?: "timeout"}")
            }
        }
    }

    private fun applySnapshot(snapshot: SnapshotDto) {
        runBlocking { withTimeoutOrNull(5_000) { applicationContext.graph.sync.applyRemoteSnapshot(snapshot) } }
    }

    private companion object {
        const val TAG = "ChronoWeaveDataLayer"
        const val PAIR_TIMEOUT_MS = 25_000L
    }
}
