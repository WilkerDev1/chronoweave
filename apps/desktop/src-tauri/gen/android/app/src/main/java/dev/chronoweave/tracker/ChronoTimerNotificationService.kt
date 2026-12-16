// Persistent "live timer" notification for ChronoWeave on Android.
//
// A `specialUse` foreground service whose only job is to keep one ongoing, silent notification
// that mirrors the active timer. The ticking clock is the system chronometer
// (`setUsesChronometer` + `setWhen`), drawn by SystemUI: the app wakes zero times per second.
//
// Lifecycle is driven entirely by `TimerNotificationPlugin.sync` (Rust `sync_timer_notification`):
//   * something running → start (or update) the foreground service;
//   * nothing running / disabled → `stopForeground(STOP_FOREGROUND_REMOVE)` + `stopSelf()`.
// The service is START_NOT_STICKY: it never resurrects itself without fresh state from the app,
// so nothing stays alive (or drains battery) when the user is idle.
//
// Stop → start races: `stop()` clears `running` synchronously before asking the service to stop,
// so a sync() that arrives before onDestroy starts a fresh service instead of re-posting into a
// dying one; self-stops use `stopSelf(startId)` (ignored when a newer start is queued), and only
// the instance that still owns the live state may clear it in onDestroy. A stale onDestroy can
// therefore never remove a notification re-posted by a later onStartCommand.
package dev.chronoweave.tracker

import android.Manifest
import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.SystemClock
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

/** Normalised snapshot pushed by the app (see `timer_notif.rs`). */
data class TimerNotificationSnapshot(
    val runningCount: Int,
    val entryId: String,
    val title: String,
    val effectiveStartEpochMs: Long?,
    val paused: Boolean,
)

class ChronoTimerNotificationService : Service() {

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        startPendingSince = 0L
        owner = this
        val snapshot = current
        // startForegroundService() obliges us to call startForeground() even when the state was
        // cleared in the meantime; otherwise the system kills the app with a RemoteServiceException.
        val notification = buildNotification(this, snapshot ?: placeholderSnapshot())
        val promoted = try {
            ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, foregroundType())
            true
        } catch (e: Exception) {
            // ForegroundServiceStartNotAllowedException (API 31+, app in background),
            // ForegroundServiceTypeException / SecurityException (manifest or OEM quirks).
            Log.w(TAG, "live timer notification not promoted: ${e.javaClass.simpleName}: ${e.message}")
            false
        }
        if (!promoted || snapshot == null) {
            stopNow(startId)
            return START_NOT_STICKY
        }
        running = true
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        // Only the instance that still owns the live state clears it. A newer start (requested after
        // `stop()` already cleared `running`) keeps its pending flag and re-posts its notification in
        // its own onStartCommand; the system removes this instance's foreground notification itself.
        if (owner === this) {
            owner = null
            running = false
            if (current == null) {
                try {
                    ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
                } catch (e: Exception) {
                    Log.d(TAG, "stopForeground on destroy: ${e.message}")
                }
            }
        }
        super.onDestroy()
    }

    private fun stopNow(startId: Int) {
        // Synchronously, before the asynchronous stop: a sync() arriving meanwhile restarts.
        running = false
        try {
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        } catch (e: Exception) {
            Log.d(TAG, "stopForeground: ${e.message}")
        }
        // Ignored when a newer start is already queued: that start re-promotes this instance.
        stopSelf(startId)
    }

    companion object {
        private const val TAG = "ChronoTimerNotif"

        const val CHANNEL_ID = "chronoweave_active_timers"
        const val NOTIFICATION_ID = 0x0C0E_0001

        const val ACTION_TIMER_TOGGLE = "dev.chronoweave.tracker.ACTION_TIMER_TOGGLE"
        const val ACTION_TIMER_STOP = "dev.chronoweave.tracker.ACTION_TIMER_STOP"
        const val EXTRA_ENTRY_ID = "entryId"
        const val EXTRA_PAUSED = "paused"

        private const val REQUEST_OPEN = 100
        private const val REQUEST_TOGGLE = 101
        private const val REQUEST_STOP = 102

        /** Latest state to display; `null` means "nothing to show". */
        @Volatile
        private var current: TimerNotificationSnapshot? = null

        /** `true` between onStartCommand (promoted) and the next stop request. */
        @Volatile
        private var running = false

        /**
         * Uptime (ms) of the last startForegroundService() not yet answered by onStartCommand;
         * `0` = none. Expires after [START_PENDING_TIMEOUT_MS] so a start the system dropped can
         * never block later starts forever.
         */
        @Volatile
        private var startPendingSince = 0L

        /** The service instance that owns the live state (set in onStartCommand). */
        @Volatile
        private var owner: ChronoTimerNotificationService? = null

        private const val START_PENDING_TIMEOUT_MS = 10_000L

        private fun startPending(): Boolean {
            val since = startPendingSince
            return since != 0L && SystemClock.uptimeMillis() - since < START_PENDING_TIMEOUT_MS
        }

        /**
         * Shows/updates the live notification, or tears it down when [snapshot] is `null`.
         * Returns `true` when the notification is (or is about to be) visible. Never throws.
         */
        @JvmStatic
        @Synchronized
        fun sync(context: Context, snapshot: TimerNotificationSnapshot?): Boolean {
            val app = context.applicationContext
            current = snapshot
            if (snapshot == null) {
                stop(app)
                return false
            }
            ensureChannel(app)
            if (running) {
                // Already foreground: just repost the notification (no service start from the
                // background, which API 31+ may forbid).
                return post(app, buildNotification(app, snapshot))
            }
            if (startPending()) return true // onStartCommand will pick up `current`.
            return try {
                startPendingSince = SystemClock.uptimeMillis()
                ContextCompat.startForegroundService(app, Intent(app, ChronoTimerNotificationService::class.java))
                true
            } catch (e: Exception) {
                // ForegroundServiceStartNotAllowedException (API 31+) / IllegalStateException
                // (API 26-30 background start) / SecurityException: log, never crash.
                startPendingSince = 0L
                Log.w(TAG, "live timer service not started: ${e.javaClass.simpleName}: ${e.message}")
                false
            }
        }

        private fun stop(app: Context) {
            if (startPending()) return // onStartCommand promotes, sees `current == null` and stops.
            val wasRunning = running
            // Cleared synchronously, before the asynchronous stopService/onDestroy: a sync() that
            // arrives in between starts a fresh service instead of re-posting into a dying one.
            running = false
            if (wasRunning) {
                try {
                    app.stopService(Intent(app, ChronoTimerNotificationService::class.java))
                } catch (e: Exception) {
                    Log.d(TAG, "stopService: ${e.message}")
                }
            }
            try {
                NotificationManagerCompat.from(app).cancel(NOTIFICATION_ID)
            } catch (e: Exception) {
                Log.d(TAG, "cancel: ${e.message}")
            }
        }

        @SuppressLint("MissingPermission")
        private fun post(app: Context, notification: Notification): Boolean {
            if (Build.VERSION.SDK_INT >= 33 &&
                ContextCompat.checkSelfPermission(app, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
            ) {
                return false
            }
            return try {
                NotificationManagerCompat.from(app).notify(NOTIFICATION_ID, notification)
                true
            } catch (e: Exception) {
                Log.w(TAG, "notify failed: ${e.message}")
                false
            }
        }

        private fun foregroundType(): Int =
            if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0

        private fun ensureChannel(context: Context) {
            if (Build.VERSION.SDK_INT < 26) return
            val nm = context.getSystemService(NotificationManager::class.java) ?: return
            if (nm.getNotificationChannel(CHANNEL_ID) != null) return
            val channel = NotificationChannel(CHANNEL_ID, "Cronómetros activos", NotificationManager.IMPORTANCE_LOW).apply {
                description = "Muestra el cronómetro en curso con acciones rápidas de pausa y detención."
                setShowBadge(false)
                enableVibration(false)
                enableLights(false)
                setSound(null, null)
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            }
            nm.createNotificationChannel(channel)
        }

        private fun placeholderSnapshot() = TimerNotificationSnapshot(
            runningCount = 1,
            entryId = "",
            title = "ChronoWeave",
            effectiveStartEpochMs = null,
            paused = true,
        )

        private fun buildNotification(context: Context, s: TimerNotificationSnapshot): Notification {
            ensureChannel(context)
            val title = if (s.paused) "En pausa · ${s.title}" else s.title
            val others = s.runningCount - 1
            val text = when {
                others == 1 -> "+1 activo"
                others > 1 -> "+$others activos"
                s.paused -> "Cronómetro en pausa"
                else -> "Cronómetro en curso"
            }
            val ticking = !s.paused && s.effectiveStartEpochMs != null

            val builder = NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_chronoweave) // ChronoWeave's white monochrome glyph
                .setContentTitle(title)
                .setContentText(text)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setSilent(true)
                .setCategory(NotificationCompat.CATEGORY_STOPWATCH)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
                .setContentIntent(openAppIntent(context))
                .setUsesChronometer(ticking)
                .setShowWhen(ticking)
            if (ticking) builder.setWhen(s.effectiveStartEpochMs!!)

            if (s.entryId.isNotEmpty()) {
                builder.addAction(
                    0,
                    if (s.paused) "Reanudar" else "Pausar",
                    actionIntent(context, ACTION_TIMER_TOGGLE, REQUEST_TOGGLE, s.entryId, s.paused),
                )
                builder.addAction(
                    0,
                    "Detener",
                    actionIntent(context, ACTION_TIMER_STOP, REQUEST_STOP, s.entryId, s.paused),
                )
            }
            return builder.build()
        }

        private fun openAppIntent(context: Context): PendingIntent {
            val intent = Intent(context, MainActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            return PendingIntent.getActivity(
                context,
                REQUEST_OPEN,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        }

        private fun actionIntent(
            context: Context,
            action: String,
            requestCode: Int,
            entryId: String,
            paused: Boolean,
        ): PendingIntent {
            val intent = Intent(context, TimerNotificationActionReceiver::class.java).apply {
                this.action = action
                putExtra(EXTRA_ENTRY_ID, entryId)
                putExtra(EXTRA_PAUSED, paused)
            }
            return PendingIntent.getBroadcast(
                context,
                requestCode,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        }

    }
}
