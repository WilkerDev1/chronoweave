package dev.chronoweave.wear.ui.timeline

import androidx.compose.runtime.Immutable
import dev.chronoweave.wear.data.PendingWearAction
import dev.chronoweave.wear.data.WearActionType
import dev.chronoweave.wear.data.WearDay
import dev.chronoweave.wear.data.WearTimer
import java.time.Instant
import java.time.ZoneId
import java.time.ZonedDateTime
import java.util.Locale

/** One worked stretch on its lane: 0 outer, 1 inner, 2 the thin line for a third (or later) overlap. */
@Immutable
data class DayBand(val index: Int, val startMin: Int, val endMin: Int, val name: String, val hex: String, val lane: Int) {
    val durationMin: Int get() = endMin - startMin
    fun holds(minute: Int): Boolean = minute in startMin until endMin
}

/** What one bezel detent visits in event mode. */
enum class DayEventKind { START, MARK, PENDING_MARK }

/** [band] indexes [DayTimeline.bands]; -1 for a mark still in this watch's queue. */
@Immutable
data class DayEvent(val minute: Int, val kind: DayEventKind, val band: Int)

/** Where the copper tip stands. */
sealed interface DayCursor {
    data object Now : DayCursor
    /** Event mode: [index] into [DayTimeline.events]. */
    data class Event(val index: Int) : DayCursor
    /** Fine scrub, one minute per detent. */
    data class Minute(val minute: Int) : DayCursor
}

/** Honest label of the whole picture. */
enum class DayStatus {
    /** No picture of today has arrived. */
    MISSING,
    /** A complete picture with nothing recorded. */
    EMPTY,
    /** Part of the history was left out: a gap means "no data". */
    PARTIAL,
    /** Complete, but true only until its last sync. */
    DATED,
    COMPLETE,
}

/** What the centre says about a minute without any worked stretch. */
enum class GapMeaning { NOT_RECORDED, NO_DATA }

/**
 * «El hilo del día» ready to draw and to walk: lanes, events and civil labels, computed once per picture away from
 * the draw phase. Minutes count from the account's midnight, so 23 and 25 hour days need no special case: the angle
 * is always `360 × minute / length`.
 */
@Immutable
class DayTimeline(
    val day: WearDay,
    val bands: List<DayBand>,
    val events: List<DayEvent>,
    /** Last minute the picture (plus what this watch can vouch for) really covers. */
    val coveredMin: Int,
) {
    val length: Int get() = day.minutes
    val markCount: Int = events.count { it.kind != DayEventKind.START }
    private val zone: ZoneId = runCatching { ZoneId.of(day.zone) }.getOrDefault(ZoneId.systemDefault())

    fun angleOf(minute: Float): Float = 360f * minute / length

    /** Minute of the day at a local instant, or null outside this day. */
    fun minuteAt(localNowMs: Long): Int? {
        val ms = day.serverNow(localNowMs) - day.dayStartMs
        return if (ms < 0L || ms >= length * 60_000L) null else (ms / 60_000L).toInt()
    }

    /** Time recorded by every stretch: parallel work counts each clock. */
    val recordedMin: Int = bands.sumOf { it.durationMin }

    /** Minutes of the wall clock with at least one stretch (a different measure from [recordedMin]). */
    val coveredWallMin: Int = run {
        var total = 0
        var end = -1
        for (b in bands) {
            val from = maxOf(b.startMin, end)
            if (b.endMin > from) total += b.endMin - from
            end = maxOf(end, b.endMin)
        }
        total
    }

    fun bandsAt(minute: Int): List<DayBand> = bands.filter { it.holds(minute) }

    /** «+N»: stretches beyond the two lanes at [minute]. */
    fun hiddenOverlapAt(minute: Int): Int = (bands.count { it.holds(minute) } - 2).coerceAtLeast(0)

    /** Starts and marks of the minute around an event, for its read-out. */
    fun marksIn(band: Int): Int = events.count { it.band == band && it.kind == DayEventKind.MARK }

    fun minuteOf(cursor: DayCursor, nowMin: Int): Int = when (cursor) {
        DayCursor.Now -> nowMin
        is DayCursor.Event -> events.getOrNull(cursor.index)?.minute ?: nowMin
        is DayCursor.Minute -> cursor.minute.coerceIn(0, maxOf(nowMin, 0))
    }

    /**
     * One detent. Event mode: back from Now lands on the last event and then visits every start and mark, two in the
     * same minute included; forward past the last one returns to Now. Fine mode moves one minute inside [0, now].
     * Null at a bound.
     */
    fun step(cursor: DayCursor, direction: Int, fine: Boolean, nowMin: Int): DayCursor? {
        if (fine) {
            val at = minuteOf(cursor, nowMin)
            val next = at + direction
            return when {
                next < 0 || (next > nowMin) -> null
                next == nowMin && direction > 0 -> DayCursor.Now
                else -> DayCursor.Minute(next)
            }
        }
        val reachable = events.indexOfLast { it.minute <= nowMin }
        val index = when (cursor) {
            DayCursor.Now -> reachable + 1
            is DayCursor.Event -> cursor.index
            // From a free minute, back goes to the event at or before it, forward to the one after it.
            is DayCursor.Minute ->
                if (direction < 0) events.indexOfLast { it.minute <= cursor.minute } + 1 else events.indexOfLast { it.minute <= cursor.minute }
        }
        val next = index + direction
        return when {
            next < 0 -> null
            next > reachable -> if (cursor == DayCursor.Now) null else DayCursor.Now
            else -> DayCursor.Event(next)
        }
    }

    fun status(localNowMs: Long, datedAfterMs: Long = DATED_AFTER_MS): DayStatus = when {
        day.cut -> DayStatus.PARTIAL
        day.serverNow(localNowMs) - day.asOfMs > datedAfterMs -> DayStatus.DATED
        bands.isEmpty() && events.isEmpty() -> DayStatus.EMPTY
        else -> DayStatus.COMPLETE
    }

    fun gapAt(minute: Int): GapMeaning =
        if (day.cut || minute > coveredMin) GapMeaning.NO_DATA else GapMeaning.NOT_RECORDED

    /** Civil time of [minute] in the account's zone; an hour repeated by a clock change carries its offset. */
    fun label(minute: Int): String {
        val t = civil(minute)
        val base = String.format(Locale.ROOT, "%02d:%02d", t.hour, t.minute)
        val repeated = zone.rules.getValidOffsets(t.toLocalDateTime()).size > 1
        return if (repeated) "$base (${t.offset.id.let { if (it == "Z") "+00:00" else it }})" else base
    }

    /** Local hour a tick stands for: skipped hours never appear, repeated ones appear twice. */
    fun hourAt(minute: Int): Int = civil(minute).hour

    private fun civil(minute: Int): ZonedDateTime =
        Instant.ofEpochMilli(day.dayStartMs + minute * 60_000L).atZone(zone)

    companion object {
        /** A picture younger than this is simply current. */
        const val DATED_AFTER_MS = 10L * 60_000L

        /**
         * [timers] only extend the stretch of a clock that can be told apart without doubt; [pending] adds this
         * watch's unsent marks, kept separate until the server confirms them.
         */
        fun of(
            day: WearDay,
            timers: List<WearTimer> = emptyList(),
            pending: List<PendingWearAction> = emptyList(),
            localNowMs: Long = day.asOfMs + day.skewMs,
        ): DayTimeline {
            val nowMin = ((day.serverNow(localNowMs) - day.dayStartMs) / 60_000L).toInt().coerceIn(0, day.minutes)
            val asOfMin = ((day.asOfMs - day.dayStartMs + 59_999L) / 60_000L).toInt().coerceIn(0, day.minutes)
            val live = liveBlocks(day, timers, asOfMin)
            val ends = IntArray(day.blocks.size) { i ->
                val b = day.blocks[i]
                (if (i in live) maxOf(b.endMin, nowMin) else b.endMin).coerceAtMost(day.minutes)
            }
            val order = day.blocks.indices.sortedWith(
                compareBy<Int> { day.blocks[it].startMin }.thenByDescending { ends[it] - day.blocks[it].startMin }.thenBy { it },
            )
            val laneEnd = IntArray(2)
            val position = IntArray(day.blocks.size)
            val bands = order.mapIndexed { at, i ->
                val b = day.blocks[i]
                val tint = day.tints[b.tint]
                val lane = if (laneEnd[0] <= b.startMin) 0 else if (laneEnd[1] <= b.startMin) 1 else 2
                if (lane < 2) laneEnd[lane] = ends[i]
                position[i] = at
                DayBand(at, b.startMin, maxOf(ends[i], b.startMin + 1), tint.name, tint.hex, lane)
            }
            val events = buildList {
                bands.forEach { add(DayEvent(it.startMin, DayEventKind.START, it.index)) }
                day.marks.forEach { add(DayEvent(it.min, DayEventKind.MARK, position[it.block])) }
                pending.forEach { a ->
                    if (a.type != WearActionType.BOOKMARK) return@forEach
                    val ms = day.serverNow(a.clientTsMs) - day.dayStartMs
                    if (ms in 0L until day.minutes * 60_000L) add(DayEvent((ms / 60_000L).toInt(), DayEventKind.PENDING_MARK, -1))
                }
            }.sortedWith(compareBy({ it.minute }, { it.kind.ordinal }, { it.band }))
            return DayTimeline(day, bands, events, coveredMin = asOfMin)
        }

        /**
         * Keeps the tip on the same event after a new picture arrives; one that no longer exists, or another day,
         * returns to Now.
         */
        fun relocate(from: DayTimeline?, to: DayTimeline, cursor: DayCursor): DayCursor {
            if (from == null || cursor == DayCursor.Now) return cursor
            if (from.day.dayStartMs != to.day.dayStartMs) return DayCursor.Now
            if (cursor !is DayCursor.Event) return cursor
            val event = from.events.getOrNull(cursor.index) ?: return DayCursor.Now
            fun same(e: DayEvent) = e.minute == event.minute && (e.kind == DayEventKind.START) == (event.kind == DayEventKind.START)
            val nth = from.events.subList(0, cursor.index).count { same(it) }
            val matches = to.events.indices.filter { same(to.events[it]) }
            return matches.getOrNull(nth)?.let { DayCursor.Event(it) } ?: matches.lastOrNull()?.let { DayCursor.Event(it) } ?: DayCursor.Now
        }

        /** A day without a picture: the bare 24 hour crown of [zone], clock changes included. */
        fun blankDay(localNowMs: Long, zone: ZoneId = ZoneId.systemDefault()): WearDay {
            val date = Instant.ofEpochMilli(localNowMs).atZone(zone).toLocalDate()
            val start = date.atStartOfDay(zone).toInstant().toEpochMilli()
            val end = date.plusDays(1).atStartOfDay(zone).toInstant().toEpochMilli()
            return WearDay(dayStartMs = start, zone = zone.id, minutes = ((end - start) / 60_000L).toInt(), cut = true, asOfMs = start)
        }

        /** Stretches still open in the picture that pair one to one with a clock started in that same minute. */
        private fun liveBlocks(day: WearDay, timers: List<WearTimer>, asOfMin: Int): Set<Int> {
            fun startMinute(t: WearTimer): Int? {
                val ms = day.serverNow(t.spanStartEpochMs ?: return null) - day.dayStartMs
                return if (!t.isRunning || ms < 0L) null else (ms / 60_000L).toInt()
            }
            val starts = timers.mapNotNull(::startMinute)
            return starts.filter { m -> starts.count { it == m } == 1 }.mapNotNullTo(HashSet()) { minute ->
                day.blocks.indices.filter { day.blocks[it].startMin == minute && day.blocks[it].endMin >= asOfMin }.singleOrNull()
            }
        }
    }
}
