package dev.chronoweave.wear.services

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.SystemClock
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.wear.ongoing.OngoingActivity
import androidx.wear.ongoing.Status
import dev.chronoweave.wear.R
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.data.WearTimer
import dev.chronoweave.wear.graph
import dev.chronoweave.wear.ui.MainActivity
import kotlinx.coroutines.runBlocking

/**
 * Foreground service that exists ONLY while at least one timer is RUNNING. It owns one Ongoing Activity whose
 * [Status.StopwatchPart] is rendered by the system (watch face chip, launcher, recents) — the app itself never
 * wakes up per second. It stops itself the moment the last running timer is paused or stopped.
 */
class OngoingTimerService : Service() {

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val state = runBlocking { applicationContext.graph.store.current() }
        val running = primaryRunning(state)
        // startForeground must always be honoured after startForegroundService(), even if we stop right away.
        val notification = buildOngoing(this, state, running)
        ServiceCompat.startForeground(
            this, NOTIFICATION_ID, notification,
            if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0,
        )
        if (running == null) {
            active = false
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
            stopSelf()
            return START_NOT_STICKY
        }
        active = true
        return START_STICKY // if killed while a clock runs, the system restarts us and we rebuild from DataStore
    }

    override fun onDestroy() {
        active = false
        super.onDestroy()
    }

    companion object {
        private const val NOTIFICATION_ID = 4311
        private const val CHANNEL_ID = "chronoweave_ongoing"
        @Volatile private var active = false

        /** Starts/refreshes the service while something runs; stops it otherwise. */
        fun sync(context: Context, state: WearState) {
            val app = context.applicationContext
            if (state.hasRunning) {
                runCatching { ContextCompat.startForegroundService(app, Intent(app, OngoingTimerService::class.java)) }
                // ForegroundServiceStartNotAllowedException when a phone push arrives in background: the
                // next foreground moment (app open / tile action) starts it.
            } else if (active) {
                app.stopService(Intent(app, OngoingTimerService::class.java))
                active = false
            }
        }

        /** Changes that require re-publishing the Ongoing status (not the ticking itself). */
        fun signature(state: WearState): Int = listOf(
            state.runningTimers.map { Triple(it.id, it.accumulatedMs, it.runningSinceEpochMs) },
            primaryRunning(state)?.id,
            state.privacyMode,
            state.runningTimers.map { it.title },
        ).hashCode()

        /** Selected timer if it runs, else the oldest running one. */
        fun primaryRunning(state: WearState): WearTimer? =
            state.focusedTimer?.takeIf { it.isRunning } ?: state.runningTimers.minByOrNull { it.startedAtEpochMs }

        private fun buildOngoing(context: Context, state: WearState, timer: WearTimer?): android.app.Notification {
            ensureChannel(context)
            val tap = PendingIntent.getActivity(
                context, 0,
                Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
            val builder = NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_timer)
                .setOngoing(true)
                .setSilent(true)
                .setOnlyAlertOnce(true)
                .setCategory(NotificationCompat.CATEGORY_STOPWATCH)
                .setContentIntent(tap)
                .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            if (timer == null) {
                return builder.setContentTitle(context.getString(R.string.app_name)).build()
            }
            val now = System.currentTimeMillis()
            val elapsed = timer.currentElapsedMs(now)
            // Rebased anchor in the elapsedRealtime timebase: excludes pauses and includes bezel adjustments.
            val effectiveStartRealtimeMs = SystemClock.elapsedRealtime() - elapsed
            val title = GlanceText.title(context, state, timer)
            val others = state.runningTimers.size - 1
            val more = if (others > 0) context.getString(R.string.ongoing_more, others) else ""
            val countShort = context.resources.getQuantityString(R.plurals.running_count, state.runningTimers.size, state.runningTimers.size)

            val status = Status.Builder()
                .addTemplate("#title# · #time##more#")
                .addTemplate("#count#") // short fallback, e.g. "2 activas"
                .addPart("title", Status.TextPart(title))
                .addPart("time", Status.StopwatchPart(effectiveStartRealtimeMs))
                .addPart("more", Status.TextPart(more))
                .addPart("count", Status.TextPart(countShort))
                .build()

            builder
                .setContentTitle(title)
                .setContentText(countShort)
                .setUsesChronometer(true)
                .setWhen(now - elapsed)

            OngoingActivity.Builder(context, NOTIFICATION_ID, builder)
                .setStaticIcon(R.drawable.ic_stat_timer)
                .setTouchIntent(tap)
                .setCategory(NotificationCompat.CATEGORY_STOPWATCH)
                .setTitle(title)
                .setContentDescription("$title, $countShort")
                .setStatus(status)
                .build()
                .apply(context)
            return builder.build()
        }

        private fun ensureChannel(context: Context) {
            val nm = context.getSystemService(NotificationManager::class.java)
            if (nm.getNotificationChannel(CHANNEL_ID) == null) {
                nm.createNotificationChannel(
                    NotificationChannel(CHANNEL_ID, context.getString(R.string.notification_channel), NotificationManager.IMPORTANCE_LOW).apply {
                        setShowBadge(false)
                        enableVibration(false)
                        setSound(null, null)
                    },
                )
            }
        }
    }
}
