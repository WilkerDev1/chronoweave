package dev.chronoweave.wear.services

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import dev.chronoweave.wear.data.PomodoroEngine
import dev.chronoweave.wear.data.PomodoroEvent
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.graph
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * One one-shot alarm at the instant the current Pomodoro phase ends — the only wake-up Pomodoro ever costs
 * (no polling, no wake lock). Re-armed or cancelled from [SurfaceRefresher] whenever the due time changes
 * (start, pause, resume, skip, stop), so a paused focus block or an idle session has no alarm at all.
 */
object PomodoroAlarm {
    private const val REQUEST_CODE = 4_217

    /** Returns the scheduled local due time (or null when cancelled). */
    fun sync(context: Context, state: WearState, now: Long = System.currentTimeMillis()): Long? {
        val app = context.applicationContext
        val am = app.getSystemService(AlarmManager::class.java) ?: return null
        val due = PomodoroEngine.dueAt(state.pomodoro, state.activeTimers, now)?.takeIf { it > now }
        val pi = PendingIntent.getBroadcast(
            app, REQUEST_CODE, Intent(app, PomodoroAlarmReceiver::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        if (due == null) {
            am.cancel(pi)
            return null
        }
        // Inexact-but-allowed-while-idle: no exact-alarm permission; Doze may defer it by a little, which is fine
        // for a focus block (the UI also completes on the visible tick and on app open).
        runCatching { am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, due, pi) }
        return due
    }
}

/** Fires at a phase end: lets the controller advance the session (and pulse once), then lets the process sleep. */
class PomodoroAlarmReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val pending = goAsync()
        val graph = context.applicationContext.graph
        graph.appScope.launch {
            try {
                withTimeoutOrNull(9_000L) { graph.pomodoro.checkDue() }
            } finally {
                pending.finish()
            }
        }
    }
}

/**
 * Distinct wrist pulse for Pomodoro phase ends (never for ticks, syncs or retries): focus done = two short taps
 * and a long one ("time for a break"); break done = one long, one short ("back to focus").
 */
object PomodoroSignal {
    private val FOCUS_DONE = longArrayOf(0, 90, 110, 90, 110, 320)
    private val FOCUS_AMP = intArrayOf(0, 180, 0, 180, 0, 255)
    private val BREAK_DONE = longArrayOf(0, 260, 140, 90)
    private val BREAK_AMP = intArrayOf(0, 220, 0, 160)

    fun pulse(context: Context, event: PomodoroEvent) {
        if (event == PomodoroEvent.FOCUS_CANCELLED) return
        val vibrator: Vibrator = context.getSystemService(VibratorManager::class.java)?.defaultVibrator ?: return
        if (!vibrator.hasVibrator()) return
        val (timings, amps) = if (event == PomodoroEvent.FOCUS_DONE) FOCUS_DONE to FOCUS_AMP else BREAK_DONE to BREAK_AMP
        val effect = if (vibrator.hasAmplitudeControl()) VibrationEffect.createWaveform(timings, amps, -1)
        else VibrationEffect.createWaveform(timings, -1)
        runCatching { vibrator.vibrate(effect) }
    }
}
