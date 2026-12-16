package dev.chronoweave.wear

import dev.chronoweave.wear.data.PendingWearAction
import dev.chronoweave.wear.data.TimerState
import dev.chronoweave.wear.data.WearActionType
import dev.chronoweave.wear.data.WearDay
import dev.chronoweave.wear.data.WearDayBlock
import dev.chronoweave.wear.data.WearDayMark
import dev.chronoweave.wear.data.WearDayTint
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.data.WearTimer
import dev.chronoweave.wear.sync.Reconciler
import dev.chronoweave.wear.sync.SnapshotDto
import dev.chronoweave.wear.sync.WireJson
import dev.chronoweave.wear.ui.timeline.DayCursor
import dev.chronoweave.wear.ui.timeline.DayEventKind
import dev.chronoweave.wear.ui.timeline.DayStatus
import dev.chronoweave.wear.ui.timeline.DayTimeline
import dev.chronoweave.wear.ui.timeline.GapMeaning
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.LocalDate
import java.time.ZoneId

/** «El hilo del día»: lanes, events, clock changes and midnight, all pure (no drawing involved). */
class DayThreadTimelineTest {

    private val min = 60_000L
    private val midnight = 1_797_393_600_000L // 16 Dec 2026 00:00, America/Santo_Domingo
    private val tints = listOf(WearDayTint("#FFAF91", "Diseño"), WearDayTint("#A5D3B7", "Lectura"), WearDayTint("#9CC4D9", "Correo"))

    private fun day(blocks: List<WearDayBlock>, marks: List<WearDayMark> = emptyList(), asOfMin: Int = 700, minutes: Int = 1440, start: Long = midnight, zone: String = "America/Santo_Domingo", cut: Boolean = false) =
        WearDay(start, zone, minutes, tints, blocks, marks, cut, asOfMs = start + asOfMin * min)

    private fun at(d: WearDay, minute: Int) = d.dayStartMs + minute * min

    @Test
    fun spec_reading_test_two_lanes_then_lectura_then_the_0945_mark() {
        // Diseño 09:00–10:20, Lectura 10:00–10:30, a mark at 09:45 in Diseño.
        val d = day(listOf(WearDayBlock(540, 80, 0), WearDayBlock(600, 30, 1)), listOf(WearDayMark(585, 0)))
        val t = DayTimeline.of(d, localNowMs = at(d, 700))
        assertEquals(110, t.recordedMin) // 1 h 50 min recorded…
        assertEquals(90, t.coveredWallMin) // …over 90 minutes of wall clock: a different measure
        val atTenTen = t.bandsAt(610)
        assertEquals(listOf(0, 1), atTenTen.map { it.lane }) // two lanes at 10:10
        assertEquals(1, t.markCount)
        // Back from Now in event mode: Lectura's start, then the 09:45 mark in Diseño, then Diseño's start.
        val now = t.minuteAt(at(d, 700))!!
        val first = t.step(DayCursor.Now, -1, fine = false, nowMin = now) as DayCursor.Event
        assertEquals(600, t.events[first.index].minute)
        assertEquals("Lectura", t.bands[t.events[first.index].band].name)
        val second = t.step(first, -1, false, now) as DayCursor.Event
        assertEquals(DayEventKind.MARK, t.events[second.index].kind)
        assertEquals("09:45", t.label(t.events[second.index].minute))
        assertEquals("Diseño", t.bands[t.events[second.index].band].name)
        val third = t.step(second, -1, false, now) as DayCursor.Event
        assertEquals("09:00", t.label(t.events[third.index].minute))
        assertNull("the first event is a bound", t.step(third, -1, false, now))
        // Forward past the last event goes back to Now; from Now forward is a bound.
        assertEquals(DayCursor.Now, t.step(first, 1, false, now))
        assertNull(t.step(DayCursor.Now, 1, false, now))
    }

    @Test
    fun overlap_lanes_reuse_a_free_lane_and_a_third_overlap_goes_inside() {
        val d = day(listOf(WearDayBlock(60, 120, 0), WearDayBlock(90, 30, 1), WearDayBlock(100, 10, 2), WearDayBlock(130, 20, 2)))
        val t = DayTimeline.of(d, localNowMs = at(d, 700))
        val lanes = t.bands.associate { it.startMin to it.lane }
        assertEquals(0, lanes[60])
        assertEquals(1, lanes[90])
        assertEquals("third at once: the thin inner line", 2, lanes[100])
        assertEquals("lane 1 is free again after 120", 1, lanes[130])
        assertEquals(1, t.hiddenOverlapAt(105)) // «+1»
        assertEquals(0, t.hiddenOverlapAt(135))
    }

    @Test
    fun equal_starts_order_by_longest_then_stably() {
        val d = day(listOf(WearDayBlock(300, 10, 1), WearDayBlock(300, 40, 0), WearDayBlock(300, 10, 2)))
        val t = DayTimeline.of(d, localNowMs = at(d, 700))
        assertEquals(listOf("Diseño", "Lectura", "Correo"), t.bands.map { it.name })
        assertEquals(listOf(0, 1, 2), t.bands.map { it.lane })
    }

    @Test
    fun two_marks_in_the_same_minute_are_two_detents() {
        val d = day(listOf(WearDayBlock(540, 80, 0)), listOf(WearDayMark(585, 0), WearDayMark(585, 0)))
        val t = DayTimeline.of(d, localNowMs = at(d, 700))
        assertEquals(2, t.markCount)
        val now = 700
        val a = t.step(DayCursor.Now, -1, false, now) as DayCursor.Event
        val b = t.step(a, -1, false, now) as DayCursor.Event
        assertEquals(585, t.events[a.index].minute)
        assertEquals(585, t.events[b.index].minute)
        assertTrue(a.index != b.index)
        // A new picture keeps the tip on the same (second) mark of that minute.
        val again = DayTimeline.of(d.copy(asOfMs = d.asOfMs + min), localNowMs = at(d, 701))
        assertEquals(b, DayTimeline.relocate(t, again, b))
    }

    @Test
    fun unsent_marks_show_separately_and_only_on_their_own_day() {
        val d = day(listOf(WearDayBlock(540, 80, 0)))
        val pending = listOf(
            PendingWearAction("b1", WearActionType.BOOKMARK, timerId = "x", clientTsMs = at(d, 610)),
            PendingWearAction("b2", WearActionType.BOOKMARK, timerId = "x", clientTsMs = midnight - 5 * min), // yesterday
            PendingWearAction("p1", WearActionType.PAUSE, timerId = "x", clientTsMs = at(d, 611)),
        )
        val t = DayTimeline.of(d, pending = pending, localNowMs = at(d, 700))
        assertEquals(listOf(610), t.events.filter { it.kind == DayEventKind.PENDING_MARK }.map { it.minute })
    }

    @Test
    fun running_clock_extends_only_its_own_unambiguous_stretch() {
        val d = day(listOf(WearDayBlock(600, 30, 1), WearDayBlock(400, 20, 0)), asOfMin = 630)
        val running = WearTimer("t", "Lectura", "#A5D3B7", TimerState.RUNNING, 0, at(d, 600), spanStartEpochMs = at(d, 600))
        val t = DayTimeline.of(d, timers = listOf(running), localNowMs = at(d, 700))
        assertEquals(700, t.bands.single { it.startMin == 600 }.endMin)
        assertEquals(420, t.bands.single { it.startMin == 400 }.endMin)
        // Two clocks started in the same minute: neither can be told apart, nothing is prolonged.
        val twin = running.copy(id = "u")
        val ambiguous = DayTimeline.of(d, timers = listOf(running, twin), localNowMs = at(d, 700))
        assertEquals(630, ambiguous.bands.single { it.startMin == 600 }.endMin)
    }

    @Test
    fun dst_days_of_23_and_25_hours_keep_angles_and_civil_labels_right() {
        val zone = ZoneId.of("America/New_York")
        fun dayOf(date: LocalDate): WearDay {
            val start = date.atStartOfDay(zone).toInstant().toEpochMilli()
            val end = date.plusDays(1).atStartOfDay(zone).toInstant().toEpochMilli()
            return day(emptyList(), minutes = ((end - start) / min).toInt(), start = start, zone = zone.id)
        }
        val spring = DayTimeline.of(dayOf(LocalDate.of(2026, 3, 8)), localNowMs = 0)
        assertEquals(1380, spring.length)
        assertEquals(180f, spring.angleOf(690f), 0.001f)
        assertEquals("01:59", spring.label(119))
        assertEquals("03:00", spring.label(120)) // 02:00 never happened: skipped, not drawn
        val fall = DayTimeline.of(dayOf(LocalDate.of(2026, 11, 1)), localNowMs = 0)
        assertEquals(1500, fall.length)
        assertEquals(360f, fall.angleOf(1500f), 0.001f)
        // 01:30 happens twice: each one carries its offset.
        val first = fall.label(90)
        val second = fall.label(150)
        assertTrue(first, first.startsWith("01:30 (") && second.startsWith("01:30 ("))
        assertTrue(first != second)
        assertEquals(1, fall.hourAt(90))
        assertEquals(1, fall.hourAt(150))
    }

    @Test
    fun midnight_archives_yesterday_and_never_paints_it_as_today() {
        val d = day(listOf(WearDayBlock(540, 80, 0)), asOfMin = 1430)
        val state = WearState(serverUrl = "http://x", hilo = d)
        val beforeMidnight = at(d, 1439)
        val afterMidnight = at(d, 1441)
        assertTrue(d.isCurrent(beforeMidnight))
        assertFalse(d.isCurrent(afterMidnight))
        // A snapshot that omits the field keeps the held picture only while its own day lasts.
        val empty = WireJson.decodeFromString(SnapshotDto.serializer(), """{"server_time_ms":$afterMidnight}""")
        assertNull(Reconciler.nextHilo(state, empty, skew = 0, localNow = afterMidnight))
        assertNotNull(Reconciler.nextHilo(state, empty.copy(serverTimeMs = beforeMidnight), skew = 0, localNow = beforeMidnight))
        // The minute clock of the new day starts from a bare crown of today, not from yesterday's blocks.
        val blank = DayTimeline.blankDay(afterMidnight, ZoneId.of("America/Santo_Domingo"))
        assertEquals(midnight + 1440 * min, blank.dayStartMs)
        assertTrue(blank.blocks.isEmpty())
        assertEquals(DayStatus.PARTIAL, DayTimeline.of(blank, localNowMs = afterMidnight).status(afterMidnight))
    }

    @Test
    fun honest_labels_for_empty_partial_and_dated_pictures() {
        val empty = day(emptyList(), asOfMin = 600)
        assertEquals(DayStatus.EMPTY, DayTimeline.of(empty, localNowMs = at(empty, 601)).status(at(empty, 601)))
        assertEquals(DayStatus.DATED, DayTimeline.of(empty, localNowMs = at(empty, 640)).status(at(empty, 640)))
        val cut = day(listOf(WearDayBlock(540, 30, 0)), cut = true)
        val t = DayTimeline.of(cut, localNowMs = at(cut, 700))
        assertEquals(DayStatus.PARTIAL, t.status(at(cut, 700)))
        assertEquals("a gap in a trimmed picture is «Sin datos»", GapMeaning.NO_DATA, t.gapAt(300))
        val full = DayTimeline.of(day(listOf(WearDayBlock(540, 30, 0)), asOfMin = 700), localNowMs = at(cut, 700))
        assertEquals(GapMeaning.NOT_RECORDED, full.gapAt(300))
        assertEquals("after the last sync nothing is vouched for", GapMeaning.NO_DATA, full.gapAt(710))
    }

    @Test
    fun fine_mode_walks_minutes_inside_the_day_and_returns_to_now() {
        val d = day(listOf(WearDayBlock(540, 80, 0)))
        val t = DayTimeline.of(d, localNowMs = at(d, 700))
        val back = t.step(DayCursor.Now, -1, fine = true, nowMin = 700)
        assertEquals(DayCursor.Minute(699), back)
        assertEquals(DayCursor.Now, t.step(back!!, 1, fine = true, nowMin = 700))
        assertNull(t.step(DayCursor.Minute(0), -1, fine = true, nowMin = 700))
        // From a free minute, event mode goes back to the event at or before it.
        val e = t.step(DayCursor.Minute(560), -1, fine = false, nowMin = 700) as DayCursor.Event
        assertEquals(540, t.events[e.index].minute)
    }

    @Test
    fun hilo_json_of_the_spec_builds_the_reading_test_picture() {
        val raw = WireJson.parseToJsonElement(CanonicalContractTest.SPEC_HILO).jsonObject["hilo"]
        val d = dev.chronoweave.wear.sync.parseHilo(raw, asOfMs = midnight + 700 * min, skewMs = 0)!!
        val t = DayTimeline.of(d, localNowMs = midnight + 700 * min)
        assertEquals(110, t.recordedMin)
        assertEquals(listOf(0, 1), t.bandsAt(610).map { it.lane })
    }
}
