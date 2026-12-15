package dev.chronoweave.wearbridge

import android.util.Log
import com.google.android.gms.wearable.MessageEvent
import com.google.android.gms.wearable.WearableListenerService
import dev.chronoweave.wearbridge.android.TAG
import dev.chronoweave.wearbridge.protocol.WearSyncProtocol

/**
 * Bound by Google Play Services whenever the watch sends a `/chronoweave/...` message, even if
 * the phone app's UI is not running. Callbacks arrive on a Play Services background thread, so
 * blocking network I/O (bounded by the HTTP timeouts) is fine here.
 *
 * Flow for `/chronoweave/action`: validate -> dedup by `client_action_id` -> queue -> forward
 * queued actions in order to `POST /api/v1/wear/action` -> push the fresh snapshot (or the
 * cached one marked `stale`, with `pending_phone_actions`) back as `/chronoweave/snapshot`.
 */
class ChronoWearPhoneListenerService : WearableListenerService() {

    override fun onMessageReceived(event: MessageEvent) {
        val engine = WearBridgeManager.engine(applicationContext)
        try {
            when (event.path) {
                WearSyncProtocol.PATH_ACTION -> {
                    val outcome = engine.handleActionMessage(event.data)
                    Log.i(TAG, "action from ${event.sourceNodeId}: $outcome")
                }
                WearSyncProtocol.PATH_REQUEST_SYNC -> engine.handleRequestSync(event.data)
                else -> Log.d(TAG, "ignoring message on ${event.path}")
            }
        } catch (e: Exception) {
            // Never crash the app process from a background binder callback.
            Log.e(TAG, "failed to handle ${event.path}", e)
        }
    }
}
