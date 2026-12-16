package dev.chronoweave.wear.ui.deck

import dev.chronoweave.wear.data.WearTimer

/** One position of the bezel on the Deck. Only a [Clock] is ever selected; the rest are doors, never triggers. */
sealed interface DeckStop {
    /** [ref] is the START's client id: the same clock is found again once the server renames it. */
    data class Clock(val timerId: String, val ref: String?) : DeckStop
    data object Express : DeckStop
    data object NewEntry : DeckStop
    data object Favorites : DeckStop
    data object Projects : DeckStop
    data object Tags : DeckStop
    data object More : DeckStop
}

/** Where the bezel stands. [beforeFirst] = Express reached by stepping back from the first clock. */
data class DeckCursor(val stop: DeckStop, val beforeFirst: Boolean = false)

/**
 * The bezel's linear track. With clocks: Express (reached backwards) ← clocks in stable start order → Express →
 * «+ Nuevo» → «Más». At rest: Express → Favorites → Projects → Tags → «Más». Pure: passing over a stop has no effect.
 */
object DeckTrack {

    /** Stable start order, paused clocks included; ids break ties so equal starts never swap. */
    fun order(timers: List<WearTimer>): List<WearTimer> =
        if (timers.size < 2) timers else timers.sortedWith(compareBy({ it.startedAtEpochMs }, { it.id }))

    fun clock(timer: WearTimer) = DeckStop.Clock(timer.id, timer.clientRef)

    private val idle = listOf(DeckStop.Express, DeckStop.Favorites, DeckStop.Projects, DeckStop.Tags, DeckStop.More)
    private val idleUnpaired = listOf(DeckStop.Express, DeckStop.More)

    /** [ordered] comes from [order]. [hasCatalog] false = nothing to pick from yet: free start and connection only. */
    fun stops(ordered: List<WearTimer>, hasCatalog: Boolean): List<DeckCursor> = when {
        ordered.isNotEmpty() -> buildList(ordered.size + 4) {
            add(DeckCursor(DeckStop.Express, beforeFirst = true))
            ordered.forEach { add(DeckCursor(clock(it))) }
            add(DeckCursor(DeckStop.Express))
            add(DeckCursor(DeckStop.NewEntry))
            add(DeckCursor(DeckStop.More))
        }
        hasCatalog -> idle.map { DeckCursor(it) }
        else -> idleUnpaired.map { DeckCursor(it) }
    }

    /** The clock a stop refers to now, under its current id. */
    fun resolve(stop: DeckStop, timers: List<WearTimer>): WearTimer? {
        val clock = stop as? DeckStop.Clock ?: return null
        return timers.firstOrNull { it.id == clock.timerId }
            ?: clock.ref?.let { ref -> timers.firstOrNull { it.clientRef == ref } }
    }

    /**
     * Keeps the cursor on the same thing after the timers change: a clock follows its client reference; one that
     * ended gives way to [fallback] (the focused clock), or to Express at rest.
     */
    fun settle(cursor: DeckCursor, track: List<DeckCursor>, timers: List<WearTimer>, fallback: WearTimer?): DeckCursor {
        resolve(cursor.stop, timers)?.let { return DeckCursor(clock(it)) }
        if (cursor.stop !is DeckStop.Clock) track.firstOrNull { it == cursor }?.let { return it }
        return fallback?.let { DeckCursor(clock(it)) } ?: DeckCursor(DeckStop.Express)
    }

    /** One detent, or null at either end. */
    fun step(cursor: DeckCursor, track: List<DeckCursor>, direction: Int): DeckCursor? {
        val at = track.indexOf(cursor)
        if (at < 0) return track.firstOrNull()
        return track.getOrNull(at + direction)
    }

    /** Crossing from the clocks to the doors (or back) is a coarser change than moving between clocks. */
    fun changesCategory(from: DeckCursor, to: DeckCursor): Boolean =
        (from.stop is DeckStop.Clock) != (to.stop is DeckStop.Clock)
}
