// Handles the "Pausar/Reanudar" and "Detener" buttons of the live timer notification.
//
// The action is delivered to Rust through TimerNotificationPlugin (which re-emits it as the Tauri
// event `timer-notification-action`). When no listener is attached yet (WebView not up, plugin not
// loaded), the action is persisted and replayed as soon as Rust registers its listener, and the app
// is asked to come to the front. Nothing here may throw: a crash in a receiver kills the process.
package dev.chronoweave.tracker

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log

class TimerNotificationActionReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent?) {
        try {
            handle(context, intent)
        } catch (e: Exception) {
            Log.w(TAG, "notification action dropped: ${e.message}")
        }
    }

    private fun handle(context: Context, intent: Intent?) {
        val entryId = intent?.getStringExtra(ChronoTimerNotificationService.EXTRA_ENTRY_ID)
        if (entryId.isNullOrBlank()) return
        val paused = intent.getBooleanExtra(ChronoTimerNotificationService.EXTRA_PAUSED, false)
        val action = when (intent.action) {
            ChronoTimerNotificationService.ACTION_TIMER_TOGGLE -> if (paused) "resume" else "pause"
            ChronoTimerNotificationService.ACTION_TIMER_STOP -> "stop"
            else -> return
        }
        if (TimerNotificationPlugin.dispatch(context, action, entryId)) return

        // Queued for replay: wake the app so its WebView registers the listener. On API 31+ the
        // system may block activity starts from notification trampolines; that is only logged.
        try {
            val launch = Intent(context, MainActivity::class.java).apply {
                addFlags(
                    Intent.FLAG_ACTIVITY_NEW_TASK or
                        Intent.FLAG_ACTIVITY_SINGLE_TOP or
                        Intent.FLAG_ACTIVITY_REORDER_TO_FRONT,
                )
            }
            context.startActivity(launch)
        } catch (e: Exception) {
            Log.d(TAG, "could not wake MainActivity: ${e.message}")
        }
    }

    private companion object {
        const val TAG = "ChronoTimerNotifAction"
    }
}
