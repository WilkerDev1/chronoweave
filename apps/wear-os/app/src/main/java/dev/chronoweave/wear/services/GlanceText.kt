package dev.chronoweave.wear.services

import android.content.Context
import dev.chronoweave.wear.R
import dev.chronoweave.wear.data.EmojiIcon
import dev.chronoweave.wear.data.PomodoroEngine
import dev.chronoweave.wear.data.PomodoroPhase
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.data.WearTimer

/** Localized strings shared by Tile, complications and the Ongoing Activity. */
object GlanceText {

    /** "2 activas · 1 pausada", "1 pausada", or "Nada en marcha" when idle. */
    fun countLabel(context: Context, state: WearState): String {
        val r = context.resources
        val running = state.runningTimers.size
        val paused = state.pausedTimers.size
        val parts = buildList {
            if (running > 0) add(r.getQuantityString(R.plurals.running_count, running, running))
            if (paused > 0) add(r.getQuantityString(R.plurals.paused_count, paused, paused))
        }
        return when (parts.size) {
            0 -> context.getString(R.string.nothing_running)
            1 -> parts[0]
            else -> context.getString(R.string.count_separator, parts[0], parts[1])
        }
    }

    /** Privacy mode replaces activity names with a generic label on every glance surface. */
    fun title(context: Context, state: WearState, timer: WearTimer): String =
        if (state.privacyMode) context.getString(R.string.privacy_generic_name)
        else timer.title.ifBlank { context.getString(R.string.free_timer) }

    fun favoriteTitle(context: Context, state: WearState, title: String): String =
        if (state.privacyMode) context.getString(R.string.privacy_generic_name) else title

    /** Title with its emoji mark (`📚 Lectura`), unless privacy mode hides names (the emoji could reveal it too). */
    fun markedTitle(context: Context, state: WearState, title: String, icon: String?): String {
        if (state.privacyMode) return context.getString(R.string.privacy_generic_name)
        val label = title.ifBlank { context.getString(R.string.free_timer) }
        val emoji = EmojiIcon.displayable(icon) ?: return label
        return "$emoji $label"
    }

    /** «Enfoque · 1/4», «Descanso · 2/4», «¡Bloque hecho! · 1/4»; null when no Pomodoro is in progress. */
    fun pomodoroLabel(context: Context, state: WearState): String? {
        val p = state.pomodoro?.takeIf { it.isActive } ?: return null
        val phase = context.getString(
            when {
                p.isBreakReady -> R.string.pomo_block_done
                p.phase == PomodoroPhase.FOCUS -> R.string.pomo_focus
                p.phase == PomodoroPhase.LONG_BREAK -> R.string.pomo_long_break
                else -> R.string.pomo_short_break
            },
        )
        return context.getString(R.string.pomo_cycle, phase, PomodoroEngine.displayBlock(p), p.cyclesPerLongBreak)
    }
}
