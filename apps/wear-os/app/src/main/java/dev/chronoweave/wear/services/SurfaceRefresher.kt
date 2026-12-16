package dev.chronoweave.wear.services

import android.content.ComponentName
import android.content.Context
import androidx.wear.tiles.TileService
import androidx.wear.watchface.complications.datasource.ComplicationDataSourceUpdateRequester
import dev.chronoweave.wear.complication.ChronoComplicationService
import dev.chronoweave.wear.data.PomodoroEngine
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.tile.ChronoTileService
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch

/**
 * Pushes state changes to the glance surfaces. Tiles and complications are refreshed only when something
 * they render actually changed (ids, states, anchors, selection, favorites, goals, privacy) — never per tick.
 * When [scope] is supplied, Binder IPCs (AlarmManager, ForegroundService, Tile, Complications) run sequentially
 * off the main thread via a conflated channel so rapid taps / bezel detents never drop UI frames.
 */
class SurfaceRefresher(context: Context, scope: CoroutineScope? = null) {
    private val app = context.applicationContext
    @Volatile private var lastSignature: Int? = null
    @Volatile private var lastOngoingSignature: Int? = null
    @Volatile private var lastPomodoroDue: Long? = -1L

    private val queue: Channel<WearState>? = scope?.let { s ->
        Channel<WearState>(Channel.CONFLATED).also { ch ->
            s.launch(Dispatchers.IO) {
                for (state in ch) {
                    applyRefresh(state)
                }
            }
        }
    }

    /** Forces the next [refresh] to re-publish the Ongoing Activity (e.g. POST_NOTIFICATIONS just granted). */
    fun invalidateOngoing() {
        lastOngoingSignature = null
    }

    fun refresh(state: WearState) {
        val ch = queue
        if (ch != null) {
            ch.trySend(state)
        } else {
            applyRefresh(state)
        }
    }

    private fun applyRefresh(state: WearState) {
        val now = System.currentTimeMillis()
        // Due instant rounded to the second: pausing / resuming / skipping re-arms, ticking does not.
        val pomoSig = PomodoroEngine.dueAt(state.pomodoro, state.activeTimers, now)?.let { it / 1000L }
        if (pomoSig != lastPomodoroDue) {
            lastPomodoroDue = pomoSig
            runCatching { PomodoroAlarm.sync(app, state, now) }
        }
        val ongoingSig = OngoingTimerService.signature(state)
        if (ongoingSig != lastOngoingSignature) {
            lastOngoingSignature = ongoingSig
            OngoingTimerService.sync(app, state)
        }
        val sig = signature(state)
        if (sig == lastSignature) return
        lastSignature = sig
        runCatching { TileService.getUpdater(app).requestUpdate(ChronoTileService::class.java) }
        runCatching {
            ComplicationDataSourceUpdateRequester
                .create(app, ComponentName(app, ChronoComplicationService::class.java))
                .requestUpdateAll()
        }
    }

    private fun signature(s: WearState): Int = listOf(
        s.activeTimers.map { listOf(it.id, it.state, it.accumulatedMs, it.runningSinceEpochMs, it.title) },
        s.focusedTimer?.id,
        s.quickActivities.firstOrNull()?.id,
        s.quickActivities.size,
        s.goals.map { it.elapsedMs to it.targetMs },
        s.dailyGoalMs,
        s.todayTotalMs,
        s.privacyMode,
        s.activeTimers.map { it.icon },
        s.quickActivities.firstOrNull()?.icon,
        s.pomodoro?.let { listOf(it.phase, it.cycleIndex, it.dueAtEpochMs, it.paused, it.isBreakReady) },
        s.accentDarkHex,
    ).hashCode()
}
