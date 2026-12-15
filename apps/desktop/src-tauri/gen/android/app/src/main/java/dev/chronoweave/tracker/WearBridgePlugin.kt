// Tauri 2 Android plugin exposing apps/android-wear-bridge to the Rust host.
//
// Copy (or symlink) this file to
//   apps/desktop/src-tauri/gen/android/app/src/main/java/dev/chronoweave/tracker/WearBridgePlugin.kt
// after `cargo tauri android init` (see apps/desktop/README.md, "Android").
//
// The Rust side (src-tauri/src/mobile.rs) registers it with
//   api.register_android_plugin("dev.chronoweave.tracker", "WearBridgePlugin")
// and calls these commands through `PluginHandle::run_mobile_plugin`. Argument
// names are camelCase on the wire (Rust structs use `rename_all = "camelCase"`).
package dev.chronoweave.tracker

import android.app.Activity
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import dev.chronoweave.wearbridge.WearBridgeManager

@InvokeArg
class SnapshotArgs {
    lateinit var snapshotJson: String
}

@InvokeArg
class PairConfigArgs {
    lateinit var serverUrl: String
    lateinit var pairingCode: String
    var ttlMs: Long? = null
}

@InvokeArg
class SyncCredsArgs {
    lateinit var serverUrl: String
    lateinit var accessToken: String
}

@TauriPlugin
class WearBridgePlugin(private val activity: Activity) : Plugin(activity) {

    /** `{ watches: [{id, display_name, is_nearby, has_app}] }` */
    @Command
    fun listWatches(invoke: Invoke) {
        WearBridgeManager.listConnectedWatches(activity)
            .addOnSuccessListener { watches ->
                invoke.resolve(JSObject().put("watches", JSArray(WearBridgeManager.watchesToJson(watches))))
            }
            .addOnFailureListener { invoke.reject(it.message ?: "could not list watches") }
    }

    /** `{ bytes }`: encoded size sent over the Data Layer (always < 4096). */
    @Command
    fun pushSnapshot(invoke: Invoke) {
        val args = invoke.parseArgs(SnapshotArgs::class.java)
        WearBridgeManager.pushSnapshotToWatch(activity, args.snapshotJson)
            .addOnSuccessListener { invoke.resolve(JSObject().put("bytes", it)) }
            .addOnFailureListener { invoke.reject(it.message ?: "snapshot not delivered") }
    }

    /** `{ reached }`: number of watches that received the pairing config. */
    @Command
    fun pushPairConfig(invoke: Invoke) {
        val args = invoke.parseArgs(PairConfigArgs::class.java)
        val ttl = args.ttlMs
        val task = if (ttl != null) {
            WearBridgeManager.pushPairConfigToWatch(activity, args.serverUrl, args.pairingCode, ttl)
        } else {
            WearBridgeManager.pushPairConfigToWatch(activity, args.serverUrl, args.pairingCode)
        }
        task
            .addOnSuccessListener { invoke.resolve(JSObject().put("reached", it)) }
            .addOnFailureListener { invoke.reject(it.message ?: "no watch reached") }
    }

    /** Encrypts and stores the token (Android Keystore), then flushes queued watch taps. */
    @Command
    fun saveSyncCreds(invoke: Invoke) {
        val args = invoke.parseArgs(SyncCredsArgs::class.java)
        Thread {
            try {
                WearBridgeManager.savePhoneSyncCredentials(activity, args.serverUrl, args.accessToken)
                invoke.resolve(JSObject().put("saved", true))
            } catch (e: Exception) {
                invoke.reject(e.message ?: "credentials rejected")
            }
        }.start()
    }

    /** Sign-out: forgets token, offline queue and cached snapshot. */
    @Command
    fun clearSyncCreds(invoke: Invoke) {
        Thread {
            WearBridgeManager.clearPhoneSyncCredentials(activity)
            invoke.resolve(JSObject().put("cleared", true))
        }.start()
    }

    /** `{ pending }`: watch actions waiting to reach the server. */
    @Command
    fun pendingActions(invoke: Invoke) {
        invoke.resolve(JSObject().put("pending", WearBridgeManager.pendingActionCount(activity)))
    }
}
