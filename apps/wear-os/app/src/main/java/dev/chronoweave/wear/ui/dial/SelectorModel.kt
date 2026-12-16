package dev.chronoweave.wear.ui.dial

import androidx.compose.runtime.Immutable
import dev.chronoweave.wear.data.EmojiIcon
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.data.WearTimer

/** What the radial selector offers. */
enum class SelectorKind(val route: String) {
    FAVORITES("favorites"), PROJECTS("projects"), TAGS("tags");

    companion object {
        fun parse(raw: String?): SelectorKind = entries.firstOrNull { it.route == raw } ?: FAVORITES
    }
}

/** One node of the rim. Names and colors are only shown: every decision uses [id]. */
@Immutable
data class SelectorNode(
    val id: String,
    val title: String,
    val colorHex: String,
    val emoji: String?,
    /** Favorites: the clock it already has («Ver reloj»). */
    val activeTimerId: String? = null,
    /** Assigning: the entry already has this project or tag, so the gesture removes it. */
    val isCurrent: Boolean = false,
)

object Selector {
    /** Nodes shown at once; longer catalogs slide under this window. */
    const val WINDOW = 6

    fun nodes(kind: SelectorKind, state: WearState, assigning: WearTimer?): List<SelectorNode> = when (kind) {
        SelectorKind.FAVORITES -> state.quickActivities.map { f ->
            SelectorNode(
                f.id, f.title, f.colorHex, EmojiIcon.displayable(f.icon),
                activeTimerId = state.activeTimers.firstOrNull { it.quickActivityId == f.id }?.id,
            )
        }
        SelectorKind.PROJECTS -> state.projects.map { p ->
            SelectorNode(
                p.id, p.name, p.colorHex, EmojiIcon.displayable(p.icon),
                isCurrent = assigning?.isScopeKnown == true && assigning.projectId == p.id,
            )
        }
        SelectorKind.TAGS -> state.tags.map { t ->
            SelectorNode(t.id, t.name, t.colorHex, EmojiIcon.displayable(t.icon), isCurrent = assigning?.tagIds?.contains(t.id) == true)
        }
    }

    /** Where the bezel starts: on what the entry already has, else on the first node. */
    fun startIndex(nodes: List<SelectorNode>): Int = nodes.indexOfFirst { it.isCurrent }.coerceAtLeast(0)

    /** First visible node after moving to [index]: the window slides only as far as it must. */
    fun slide(first: Int, index: Int, count: Int, window: Int = WINDOW): Int {
        if (count <= window) return 0
        val moved = when {
            index < first -> index
            index >= first + window -> index - window + 1
            else -> first
        }
        return moved.coerceIn(0, count - window)
    }
}
