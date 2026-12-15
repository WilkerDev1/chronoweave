package dev.chronoweave.wear

import dev.chronoweave.wear.data.GoalPeriod
import dev.chronoweave.wear.data.Pacing
import dev.chronoweave.wear.data.SyncChannel
import dev.chronoweave.wear.data.TimeMath
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.sync.Reconciler
import dev.chronoweave.wear.sync.parseGoalPeriod
import dev.chronoweave.wear.sync.parseSnapshotEnvelope
import dev.chronoweave.wear.ui.goals.goalPeriodLabelRes
import dev.chronoweave.wear.ui.goals.pacingLabelRes
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.w3c.dom.Element
import java.io.File
import java.time.LocalDateTime
import java.time.ZoneOffset
import javax.xml.parsers.DocumentBuilderFactory

/** `goals_summary[].period` parsing and the Spanish / English labels the goals dial shows for it. */
class GoalPeriodLocalizationTest {

    // ---- period parsing ---------------------------------------------------------------------------------

    private fun snapshotWithPeriod(periodJson: String?): String {
        val period = periodJson?.let { """, "period": $it""" } ?: ""
        return """{
  "v": 1, "server_time_ms": 1765800000000, "today_total_ms": 0,
  "active_timers": [], "quick_activities": [],
  "goals_summary": [
    { "id": "g1", "name": "Lectura", "actual_ms": 600000, "target_ms": 3600000, "pacing": "behind"$period }
  ]
}"""
    }

    private fun goalFor(periodJson: String?) =
        Reconciler.apply(WearState(serverUrl = "http://x"), parseSnapshotEnvelope(snapshotWithPeriod(periodJson))!!, 1_000L, SyncChannel.DIRECT)
            .goals.single()

    @Test
    fun day_week_month_custom_are_parsed_and_known() {
        mapOf(
            "\"day\"" to GoalPeriod.DAY,
            "\"week\"" to GoalPeriod.WEEK,
            "\"month\"" to GoalPeriod.MONTH,
            "\"custom\"" to GoalPeriod.CUSTOM,
        ).forEach { (wire, expected) ->
            val g = goalFor(wire)
            assertEquals(wire, expected, g.period)
            assertTrue(wire, g.periodKnown)
            assertEquals(Pacing.BEHIND, g.pacing)
            assertEquals("Lectura", g.title)
        }
    }

    @Test
    fun omitted_or_null_period_defaults_to_day_without_a_badge() {
        for (wire in listOf(null, "null", "\"\"")) {
            val g = goalFor(wire)
            assertEquals("$wire", GoalPeriod.DAY, g.period)
            assertFalse("$wire must not be labelled Hoy", g.periodKnown)
        }
    }

    @Test
    fun unknown_period_falls_back_to_day_and_does_not_break_the_snapshot() {
        val g = goalFor("\"fortnight\"")
        assertEquals(GoalPeriod.DAY, g.period)
        assertFalse(g.periodKnown)
    }

    @Test
    fun period_parser_accepts_storage_spellings_case_and_spaces() {
        assertEquals(GoalPeriod.DAY, parseGoalPeriod("daily"))
        assertEquals(GoalPeriod.WEEK, parseGoalPeriod(" Weekly "))
        assertEquals(GoalPeriod.MONTH, parseGoalPeriod("MONTHLY"))
        assertEquals(GoalPeriod.MONTH, parseGoalPeriod("Month"))
        assertEquals(GoalPeriod.CUSTOM, parseGoalPeriod("range"))
        assertNull(parseGoalPeriod(null))
        assertNull(parseGoalPeriod("   "))
        assertNull(parseGoalPeriod("weekday"))
    }

    // ---- local pacing fallback -------------------------------------------------------------------------

    @Test
    fun month_progress_counts_days_since_the_first() {
        // 2026-12-16 15:00 UTC: 15 full days + half of the 07:00–23:00 window, out of 31 days.
        val now = LocalDateTime.of(2026, 12, 16, 15, 0).toInstant(ZoneOffset.UTC).toEpochMilli()
        assertEquals(15.5 / 31.0, TimeMath.periodProgress(GoalPeriod.MONTH, now, ZoneOffset.UTC), 1e-9)
        val first = LocalDateTime.of(2026, 2, 1, 6, 0).toInstant(ZoneOffset.UTC).toEpochMilli()
        assertEquals(0.0, TimeMath.periodProgress(GoalPeriod.MONTH, first, ZoneOffset.UTC), 1e-9)
    }

    @Test
    fun custom_progress_is_neutral_so_local_pacing_never_reads_behind() {
        val now = LocalDateTime.of(2026, 12, 16, 22, 0).toInstant(ZoneOffset.UTC).toEpochMilli()
        val p = TimeMath.periodProgress(GoalPeriod.CUSTOM, now, ZoneOffset.UTC)
        assertEquals(Pacing.ON_TRACK, TimeMath.pacing(0L, 3_600_000L, p))
    }

    // ---- labels -----------------------------------------------------------------------------------------

    private val es by lazy { readStrings("values") }
    private val en by lazy { readStrings("values-en") }

    @Test
    fun spanish_period_badges() {
        assertEquals("Hoy", es.text(goalPeriodLabelRes(GoalPeriod.DAY)))
        assertEquals("Semana", es.text(goalPeriodLabelRes(GoalPeriod.WEEK)))
        assertEquals("Mes", es.text(goalPeriodLabelRes(GoalPeriod.MONTH)))
        assertEquals("Período", es.text(goalPeriodLabelRes(GoalPeriod.CUSTOM)))
    }

    @Test
    fun english_period_badges() {
        assertEquals("Today", en.text(goalPeriodLabelRes(GoalPeriod.DAY)))
        assertEquals("Week", en.text(goalPeriodLabelRes(GoalPeriod.WEEK)))
        assertEquals("Month", en.text(goalPeriodLabelRes(GoalPeriod.MONTH)))
        assertEquals("Range", en.text(goalPeriodLabelRes(GoalPeriod.CUSTOM)))
    }

    @Test
    fun spanish_pacing_badges_match_the_web_app() {
        assertEquals("Cumplido", es.text(pacingLabelRes(Pacing.MET)))
        assertEquals("Adelantado", es.text(pacingLabelRes(Pacing.AHEAD)))
        assertEquals("En ritmo", es.text(pacingLabelRes(Pacing.ON_TRACK)))
        assertEquals("Atrasado", es.text(pacingLabelRes(Pacing.BEHIND)))
    }

    @Test
    fun badges_and_buttons_fit_a_192dp_round_screen() {
        val badges = Pacing.entries.map { pacingLabelRes(it) } + GoalPeriod.entries.map { goalPeriodLabelRes(it) }
        val buttons = listOf(
            R.string.action_start, R.string.action_pause, R.string.action_resume, R.string.action_stop,
            R.string.action_undo, R.string.action_adjust, R.string.action_confirm, R.string.action_cancel,
            R.string.action_open, R.string.pair_button, R.string.unpair, R.string.favorites, R.string.settings,
            R.string.state_running, R.string.state_paused,
        )
        for (strings in listOf(es, en)) {
            badges.forEach { id -> assertTrue("badge '${strings.text(id)}' too long", strings.text(id).length <= 10) }
            buttons.forEach { id -> assertTrue("label '${strings.text(id)}' too long", strings.text(id).length <= 12) }
        }
    }

    @Test
    fun every_translatable_spanish_string_has_an_english_translation() {
        val missing = es.translatable - en.all.keys
        assertTrue("missing in values-en: $missing", missing.isEmpty())
        val stale = en.all.keys - es.all.keys
        assertTrue("values-en has keys the default locale lacks: $stale", stale.isEmpty())
    }

    @Test
    fun spanish_strings_have_no_english_leakage() {
        val english = Regex(
            """\b(the|and|start|stop|pause|resume|today|week|month|goal|goals|pair|paired|sync|settings|running|paused|tile|dial|favorites|error|failed|offline|server)\b""",
            RegexOption.IGNORE_CASE,
        )
        val leaks = es.all.filterKeys { it in es.translatable }.filterValues { english.containsMatchIn(it) }
        assertTrue("English words in Spanish strings: $leaks", leaks.isEmpty())
    }

    @Test
    fun spanish_plurals_agree_in_number() {
        assertEquals("%d activa", es.all["running_count#one"])
        assertEquals("%d activas", es.all["running_count#other"])
        assertEquals("+%d activa", es.all["other_active#one"])
        assertEquals("+%d activas", es.all["other_active#other"])
        assertEquals("%d pausadas", es.all["paused_count#other"])
    }

    // ---- helpers ----------------------------------------------------------------------------------------

    private class Strings(val all: Map<String, String>, val translatable: Set<String>, private val names: Map<Int, String>) {
        fun text(id: Int): String = all[names.getValue(id)] ?: error("no value for ${names[id]}")
    }

    /** Parses `src/main/res/<dir>/strings.xml`; plurals become `name#quantity`, keyed by R ids via reflection. */
    private fun readStrings(dir: String): Strings {
        val file = listOf("src/main/res/$dir/strings.xml", "app/src/main/res/$dir/strings.xml").map(::File).first { it.exists() }
        val doc = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(file)
        val all = linkedMapOf<String, String>()
        val translatable = linkedSetOf<String>()
        val strings = doc.getElementsByTagName("string")
        for (i in 0 until strings.length) {
            val e = strings.item(i) as Element
            val name = e.getAttribute("name")
            all[name] = e.textContent.replace("\\'", "'")
            if (e.getAttribute("translatable") != "false") translatable += name
        }
        val plurals = doc.getElementsByTagName("plurals")
        for (i in 0 until plurals.length) {
            val p = plurals.item(i) as Element
            val items = p.getElementsByTagName("item")
            for (j in 0 until items.length) {
                val item = items.item(j) as Element
                val key = "${p.getAttribute("name")}#${item.getAttribute("quantity")}"
                all[key] = item.textContent
                translatable += key
            }
        }
        val names = R.string::class.java.fields.associate { it.getInt(null) to it.name }
        return Strings(all, translatable, names)
    }
}
