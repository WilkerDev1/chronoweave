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
import dev.chronoweave.wear.data.PomodoroEngine
import dev.chronoweave.wear.data.WearTimer
import dev.chronoweave.wear.graph
import dev.chronoweave.wear.ui.DeepLinks
import dev.chronoweave.wear.ui.MainActivity
import kotlinx.coroutines.runBlocking

/**
 * Foreground service that exists ONLY while at least one timer is RUNNING or a Pomodoro focus block counts down
 * ([OngoingPolicy.shouldRun]). It owns one Ongoing Activity whose [Status.StopwatchPart] / [Status.TimerPart] is
 * rendered by the system (watch-face bubble on One UI Watch, launcher, recents) — the app itself never wakes up per
 * second. It stops itself the moment nothing runs.
 */
class OngoingTimerService : Service() {

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val state = runBlocking { applicationContext.graph.store.current() }
        val now = System.currentTimeMillis()
        val run = OngoingPolicy.shouldRun(state, now)
        // startForeground must always be honoured after startForegroundService(), even if we stop right away.
        val notification = buildOngoing(this, state, now)
        ServiceCompat.startForeground(
            this, NOTIFICATION_ID, notification,
            if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0,
        )
        if (!run) {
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
        @Volatile private var active = false

        /** True while the foreground service holds the Ongoing Activity. */
        val isActive: Boolean get() = active

        /** Starts/refreshes the service while something runs; stops it otherwise (no-op when already stopped). */
        fun sync(context: Context, state: WearState) {
            val app = context.applicationContext
            if (OngoingPolicy.shouldRun(state, System.currentTimeMillis())) {
                runCatching { ContextCompat.startForegroundService(app, Intent(app, OngoingTimerService::class.java)) }
                // ForegroundServiceStartNotAllowedException when a phone push arrives in background: the
                // next foreground moment (app open / tile action) starts it.
            } else {
                // Unconditional: after process death `active` is false although a sticky restart may be pending.
                runCatching { app.stopService(Intent(app, OngoingTimerService::class.java)) }
                active = false
            }
        }

        /** Changes that require re-publishing the Ongoing status (not the ticking itself). */
        fun signature(state: WearState): Int = OngoingPolicy.signature(state)

        /** Selected timer if it runs, else the oldest running one. */
        fun primaryRunning(state: WearState): WearTimer? = OngoingPolicy.primaryRunning(state)

        private fun buildOngoing(context: Context, state: WearState, now: Long): android.app.Notification {
            ensureChannel(context)
            // A tap opens the Deck on the clock this bubble shows (revalidated by the app: it may have stopped since).
            val tapIntent = Intent(context, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
                .putExtra(DeepLinks.EXTRA_ACTION, DeepLinks.ACTION_OPEN_DECK)
            OngoingPolicy.primaryRunning(state)?.let { tapIntent.putExtra(DeepLinks.EXTRA_TIMER_ID, it.id) }
            val tap = PendingIntent.getActivity(
                context, 0, tapIntent,
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
            val builder = NotificationCompat.Builder(context, OngoingPolicy.CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_timer)
                .setOngoing(true)
                .setSilent(true)
                .setOnlyAlertOnce(true)
                .setVisibility(OngoingPolicy.VISIBILITY) // One UI Watch only pins PUBLIC ongoing activities on the face
                .setPriority(OngoingPolicy.PRIORITY)
                .setCategory(NotificationCompat.CATEGORY_STOPWATCH)
                .setContentIntent(tap)
                .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            val mode = OngoingPolicy.mode(state, now)
            val timer = OngoingPolicy.primaryRunning(state)
            val pomo = state.pomodoro
            if (mode == OngoingPolicy.Mode.NONE || (mode == OngoingPolicy.Mode.STOPWATCH && timer == null) ||
                (mode == OngoingPolicy.Mode.POMODORO_FOCUS && pomo == null)
            ) {
                return builder.setContentTitle(context.getString(R.string.app_name)).build()
            }
            val realtimeNow = SystemClock.elapsedRealtime()
            val countShort = context.resources.getQuantityString(R.plurals.running_count, state.runningTimers.size, state.runningTimers.size)
            val title: String
            val description: String
            val status: Status
            if (mode == OngoingPolicy.Mode.POMODORO_FOCUS && pomo != null) {
                // Focus block: a countdown to the block end, rendered by the system (no per-second wakeups).
                val remaining = PomodoroEngine.remainingMs(pomo, state.activeTimers, now)
                val linked = PomodoroEngine.linkedTimer(pomo, state.activeTimers)
                title = linked?.let { GlanceText.title(context, state, it) } ?: context.getString(R.string.pomo_focus)
                val focusLabel = context.getString(R.string.pomo_focus)
                status = Status.Builder()
                    .addTemplate("#focus# · #time#")
                    .addTemplate("#time#")
                    .addPart("focus", Status.TextPart(focusLabel))
                    .addPart("time", Status.TimerPart(realtimeNow + remaining))
                    .build()
                description = "$focusLabel, $title"
                builder
                    .setContentTitle(title)
                    .setContentText(focusLabel)
                    .setUsesChronometer(true)
                    .setChronometerCountDown(true)
                    .setWhen(now + remaining)
            } else {
                val t = timer!!
                val elapsed = t.currentElapsedMs(now)
                // Rebased anchor in the elapsedRealtime timebase: excludes pauses and includes bezel adjustments.
                val effectiveStartRealtimeMs = realtimeNow - elapsed
                title = GlanceText.title(context, state, t)
                val others = state.runningTimers.size - 1
                val more = if (others > 0) context.getString(R.string.ongoing_more, others) else ""
                status = Status.Builder()
                    .addTemplate("#title# · #time##more#")
                    .addTemplate("#count#") // short fallback, e.g. "2 activas"
                    .addPart("title", Status.TextPart(title))
                    .addPart("time", Status.StopwatchPart(effectiveStartRealtimeMs))
                    .addPart("more", Status.TextPart(more))
                    .addPart("count", Status.TextPart(countShort))
                    .build()
                description = "$title, $countShort"
                builder
                    .setContentTitle(title)
                    .setContentText(countShort)
                    .setUsesChronometer(true)
                    .setWhen(now - elapsed)
            }

            OngoingActivity.Builder(context, NOTIFICATION_ID, builder)
                .setStaticIcon(R.drawable.ic_stat_timer)
                .setAnimatedIcon(R.drawable.ic_stat_timer) // One UI Watch reads the animated slot for the face bubble
                .setTouchIntent(tap)
                .setCategory(NotificationCompat.CATEGORY_STOPWATCH)
                .setTitle(title)
                .setContentDescription(description)
                .setStatus(status)
                .build()
                .apply(context)
            return builder.build()
        }

        private fun ensureChannel(context: Context) {
            val nm = context.getSystemService(NotificationManager::class.java)
            if (nm.getNotificationChannel(OngoingPolicy.LEGACY_CHANNEL_ID) != null) {
                nm.deleteNotificationChannel(OngoingPolicy.LEGACY_CHANNEL_ID) // LOW importance cached on old installs
            }
            if (nm.getNotificationChannel(OngoingPolicy.CHANNEL_ID) == null) {
                nm.createNotificationChannel(
                    NotificationChannel(OngoingPolicy.CHANNEL_ID, context.getString(R.string.notification_channel), OngoingPolicy.CHANNEL_IMPORTANCE).apply {
                        setShowBadge(false)
                        enableVibration(false)
                        enableLights(false)
                        setSound(null, null) // 100 % silent despite DEFAULT importance
                        lockscreenVisibility = OngoingPolicy.VISIBILITY
                    },
                )
            }
        }
    }
}
