package dev.chronoweave.wear.services

import android.content.ComponentName
import android.content.Context
import androidx.wear.tiles.TileService
import androidx.wear.watchface.complications.datasource.ComplicationDataSourceUpdateRequester
import dev.chronoweave.wear.complication.ChronoComplicationService
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.tile.ChronoTileService

/**
 * Pushes state changes to the glance surfaces. Tiles and complications are refreshed only when something
 * they render actually changed (ids, states, anchors, selection, favorites, goals, privacy) — never per tick.
 */
class SurfaceRefresher(context: Context) {
    private val app = context.applicationContext
    @Volatile private var lastSignature: Int? = null
    @Volatile private var lastOngoingSignature: Int? = null

    fun refresh(state: WearState) {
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
    ).hashCode()
}
