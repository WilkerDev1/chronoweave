package dev.chronoweave.wear.services

import android.content.Context
import dev.chronoweave.wear.R
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.data.WearTimer

/** Localized strings shared by Tile, complications and the Ongoing Activity. */
object GlanceText {

    /** "2 activas · 1 pausada", "1 pausada", or "Favoritas" when idle. */
    fun countLabel(context: Context, state: WearState): String {
        val r = context.resources
        val running = state.runningTimers.size
        val paused = state.pausedTimers.size
        val parts = buildList {
            if (running > 0) add(r.getQuantityString(R.plurals.running_count, running, running))
            if (paused > 0) add(r.getQuantityString(R.plurals.paused_count, paused, paused))
        }
        return when (parts.size) {
            0 -> context.getString(R.string.favorites)
            1 -> parts[0]
            else -> context.getString(R.string.count_separator, parts[0], parts[1])
        }
    }

    /** Privacy mode replaces activity names with a generic label on every glance surface. */
    fun title(context: Context, state: WearState, timer: WearTimer): String =
        if (state.privacyMode) context.getString(R.string.privacy_generic_name) else timer.title

    fun favoriteTitle(context: Context, state: WearState, title: String): String =
        if (state.privacyMode) context.getString(R.string.privacy_generic_name) else title
}
