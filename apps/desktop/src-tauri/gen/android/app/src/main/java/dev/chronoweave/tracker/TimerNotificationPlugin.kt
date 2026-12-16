// Tauri 2 Android plugin: live timer notification + POST_NOTIFICATIONS permission.
//
// The Rust side (src-tauri/src/timer_notif.rs) registers it with
//   api.register_android_plugin("dev.chronoweave.tracker", "TimerNotificationPlugin")
// then attaches a Rust Channel through the built-in `registerListener` command (event "action").
// Notification button taps (TimerNotificationActionReceiver) reach Rust through that channel and
// are re-emitted as the Tauri event `timer-notification-action` `{ action, entry_id }`.
//
// Commands (camelCase args on the wire):
//   sync                     { show, runningCount, entryId?, title, effectiveStartEpochMs?, paused } → { shown }
//   requestPostNotifications {}                                                                   → { granted }
package dev.chronoweave.tracker

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.util.Log
import androidx.core.app.ActivityCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import org.json.JSONArray
import org.json.JSONObject
import java.lang.ref.WeakReference

@InvokeArg
class TimerNotificationArgs {
    var show: Boolean = false
    var runningCount: Int = 0
    var entryId: String? = null
    var title: String = ""
    var effectiveStartEpochMs: Long? = null
    var paused: Boolean = false
}

@TauriPlugin(
    permissions = [
        Permission(strings = [Manifest.permission.POST_NOTIFICATIONS], alias = TimerNotificationPlugin.PERMISSION_ALIAS),
    ],
)
class TimerNotificationPlugin(private val activity: Activity) : Plugin(activity) {

    init {
        instanceRef = WeakReference(this)
    }

    /** Shows/updates (or removes) the live notification. Never rejects for OS refusals. */
    @Command
    fun sync(invoke: Invoke) {
        val args = try {
            invoke.parseArgs(TimerNotificationArgs::class.java)
        } catch (e: Exception) {
            invoke.reject("invalid timer notification args: ${e.message}")
            return
        }
        val entryId = args.entryId?.trim().orEmpty()
        val snapshot = if (args.show && args.runningCount > 0 && entryId.isNotEmpty()) {
            TimerNotificationSnapshot(
                runningCount = args.runningCount,
                entryId = entryId,
                title = args.title.ifBlank { "Cronómetro activo" },
                effectiveStartEpochMs = args.effectiveStartEpochMs?.takeIf { it > 0 },
                paused = args.paused,
            )
        } else {
            null
        }
        val shown = try {
            ChronoTimerNotificationService.sync(activity.applicationContext, snapshot)
        } catch (e: Exception) {
            Log.w(TAG, "live timer notification sync failed: ${e.message}")
            false
        }
        invoke.resolve(JSObject().put("shown", shown))
    }

    /**
     * Asks for POST_NOTIFICATIONS (API 33+) at most while Android still allows a prompt; never
     * nags: once asked and denied without rationale, it just reports `granted: false`.
     */
    @Command
    fun requestPostNotifications(invoke: Invoke) {
        val ctx = activity.applicationContext
        if (Build.VERSION.SDK_INT < 33 || hasPostPermission(ctx)) {
            invoke.resolve(JSObject().put("granted", notificationsEnabled(ctx)))
            return
        }
        val prefs = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val asked = prefs.getBoolean(KEY_ASKED, false)
        val rationale = ActivityCompat.shouldShowRequestPermissionRationale(activity, Manifest.permission.POST_NOTIFICATIONS)
        if (asked && !rationale) {
            invoke.resolve(JSObject().put("granted", false))
            return
        }
        prefs.edit().putBoolean(KEY_ASKED, true).apply()
        try {
            requestPermissionForAlias(PERMISSION_ALIAS, invoke, "postNotificationsCallback")
        } catch (e: Exception) {
            Log.w(TAG, "permission prompt failed: ${e.message}")
            invoke.resolve(JSObject().put("granted", false))
        }
    }

    @PermissionCallback
    fun postNotificationsCallback(invoke: Invoke) {
        val ctx = activity.applicationContext
        invoke.resolve(JSObject().put("granted", hasPostPermission(ctx) && notificationsEnabled(ctx)))
    }

    /** Rust attaches its channel here; replay taps that arrived while nobody was listening. */
    @Command
    override fun registerListener(invoke: Invoke) {
        super.registerListener(invoke)
        flushPending(activity.applicationContext)
    }

    private fun flushPending(context: Context) {
        val actions = drainPending(context)
        for (payload in actions) {
            try {
                trigger(EVENT_ACTION, payload)
            } catch (e: Exception) {
                Log.w(TAG, "replay of notification action failed: ${e.message}")
            }
        }
    }

    companion object {
        private const val TAG = "ChronoTimerNotifPlugin"
        const val PERMISSION_ALIAS = "postNotifications"
        const val EVENT_ACTION = "action"

        private const val PREFS = "chronoweave_timer_notification"
        private const val KEY_ASKED = "post_notifications_asked"
        private const val KEY_PENDING = "pending_actions"
        private const val MAX_PENDING = 16
        /** A queued tap older than this is stale (the user moved on): it is dropped, not replayed. */
        private const val PENDING_TTL_MS = 10 * 60 * 1000L

        @Volatile
        private var instanceRef: WeakReference<TimerNotificationPlugin>? = null

        private val lock = Any()

        /**
         * Delivers a notification action to Rust. Returns `false` when no listener is attached;
         * the action is then persisted and replayed on the next `registerListener`.
         */
        @JvmStatic
        fun dispatch(context: Context, action: String, entryId: String): Boolean {
            val payload = JSObject().put("action", action).put("entry_id", entryId)
            val plugin = instanceRef?.get()
            if (plugin != null && plugin.hasListener(EVENT_ACTION)) {
                try {
                    plugin.trigger(EVENT_ACTION, payload)
                    return true
                } catch (e: Exception) {
                    Log.w(TAG, "notification action not delivered live: ${e.message}")
                }
            }
            enqueue(context.applicationContext, action, entryId)
            return false
        }

        private fun hasPostPermission(ctx: Context): Boolean =
            Build.VERSION.SDK_INT < 33 ||
                ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

        private fun notificationsEnabled(ctx: Context): Boolean = try {
            NotificationManagerCompat.from(ctx).areNotificationsEnabled()
        } catch (e: Exception) {
            true
        }

        private fun enqueue(context: Context, action: String, entryId: String) = synchronized(lock) {
            try {
                val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                val list = JSONArray(prefs.getString(KEY_PENDING, "[]"))
                list.put(JSONObject().put("action", action).put("entry_id", entryId).put("ts", System.currentTimeMillis()))
                val trimmed = JSONArray()
                val start = maxOf(0, list.length() - MAX_PENDING)
                for (i in start until list.length()) trimmed.put(list.get(i))
                prefs.edit().putString(KEY_PENDING, trimmed.toString()).apply()
            } catch (e: Exception) {
                Log.w(TAG, "could not queue notification action: ${e.message}")
            }
        }

        private fun drainPending(context: Context): List<JSObject> = synchronized(lock) {
            try {
                val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                val raw = prefs.getString(KEY_PENDING, null) ?: return emptyList()
                prefs.edit().remove(KEY_PENDING).apply()
                val list = JSONArray(raw)
                val now = System.currentTimeMillis()
                val out = ArrayList<JSObject>(list.length())
                for (i in 0 until list.length()) {
                    val o = list.optJSONObject(i) ?: continue
                    if (now - o.optLong("ts", 0L) > PENDING_TTL_MS) continue
                    val action = o.optString("action")
                    val entryId = o.optString("entry_id")
                    if (action.isEmpty() || entryId.isEmpty()) continue
                    out.add(JSObject().put("action", action).put("entry_id", entryId))
                }
                out
            } catch (e: Exception) {
                Log.w(TAG, "could not read queued notification actions: ${e.message}")
                emptyList()
            }
        }
    }
}
