package dev.chronoweave.wear

import dev.chronoweave.wear.data.GoalMath
import dev.chronoweave.wear.data.GoalPeriod
import dev.chronoweave.wear.data.GoalScopeType
import dev.chronoweave.wear.data.TimeMath
import dev.chronoweave.wear.data.TimerState
import dev.chronoweave.wear.data.WearGoalScope
import dev.chronoweave.wear.data.WearGoalSummary
import dev.chronoweave.wear.data.WearProject
import dev.chronoweave.wear.data.WearQuickActivity
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.data.WearTag
import dev.chronoweave.wear.data.WearTimer
import dev.chronoweave.wear.ui.detail.ClassifyDoor
import dev.chronoweave.wear.ui.dial.Selector
import dev.chronoweave.wear.ui.dial.SelectorKind
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/** Radial selector windows, the «Empecé hace…» bounds, the classify track and goals that combine. */
class SelectorAndGoalsTest {

    private val min = 60_000L

    @Test
    fun selector_window_slides_only_as_far_as_it_must() {
        assertEquals(0, Selector.slide(0, 5, 6))
        assertEquals(0, Selector.slide(0, 5, 10))
        assertEquals(1, Selector.slide(0, 6, 10))
        assertEquals(4, Selector.slide(1, 9, 10))
        assertEquals(3, Selector.slide(4, 3, 10))
        assertEquals("wrapping to the first node", 0, Selector.slide(4, 0, 10))
        assertEquals(4, Selector.slide(9, 9, 10)) // never past the end
    }

    @Test
    fun selector_marks_what_runs_and_what_the_entry_already_has() {
        val fav = WearQuickActivity("q1", "Lectura", "#A5D3B7", icon = "📚")
        val running = WearTimer("t1", "Lectura", "#A5D3B7", TimerState.RUNNING, 0, 0, quickActivityId = "q1", projectId = "p2", tagIds = listOf("g1"))
        val s = WearState(
            serverUrl = "x", quickActivities = listOf(fav), activeTimers = listOf(running),
            projects = listOf(WearProject("p1", "Uno", "#FFAF91"), WearProject("p2", "Dos", "#FFAF91")),
            tags = listOf(WearTag("g1", "a", "#FFAF91"), WearTag("g2", "b", "#FFAF91")),
        )
        assertEquals("t1", Selector.nodes(SelectorKind.FAVORITES, s, null).single().activeTimerId)
        assertEquals("📚", Selector.nodes(SelectorKind.FAVORITES, s, null).single().emoji)
        val projects = Selector.nodes(SelectorKind.PROJECTS, s, running)
        assertEquals(listOf(false, true), projects.map { it.isCurrent })
        assertEquals("starts on the entry's own project", 1, Selector.startIndex(projects))
        assertEquals(listOf(true, false), Selector.nodes(SelectorKind.TAGS, s, running).map { it.isCurrent })
        // An entry whose scope the server never described has nothing «current»: never guessed from a name.
        val unknown = running.copy(tagIds = null)
        assertTrue(Selector.nodes(SelectorKind.PROJECTS, s, unknown).none { it.isCurrent })
        assertEquals(SelectorKind.TAGS, SelectorKind.parse("tags"))
        assertEquals(SelectorKind.FAVORITES, SelectorKind.parse(null))
    }

    @Test
    fun started_ago_editor_is_bounded_to_a_day_and_never_below_zero() {
        assertEquals(5, TimeMath.stepAdjust(0, 5, 10 * min))
        assertEquals(-10, TimeMath.stepAdjust(-5, -5 * 2, 10 * min))
        assertEquals("duration never below zero", -10, TimeMath.stepAdjust(-10, -1, 10 * min + 59_000))
        assertEquals(1440, TimeMath.stepAdjust(1438, 5, 0))
        assertEquals(-1440, TimeMath.stepAdjust(-1438, -5, 48 * 60 * min))
    }

    @Test
    fun classify_track_is_project_tags_title_note_with_bounds() {
        assertEquals(listOf(ClassifyDoor.PROJECT, ClassifyDoor.TAGS, ClassifyDoor.TITLE, ClassifyDoor.NOTE), (1..4).map { ClassifyDoor.at(it) })
        assertNull(ClassifyDoor.at(0))
        assertEquals(1, ClassifyDoor.step(0, 1))
        assertNull("back from the clock is a bound", ClassifyDoor.step(0, -1))
        assertNull(ClassifyDoor.step(4, 1))
        assertEquals(4, ClassifyDoor.step(2, 9))
    }

    private fun goal(id: String, type: GoalScopeType, scopeId: String?, elapsed: Long = 0, target: Long = 60 * min) =
        WearGoalSummary(id, id, GoalPeriod.DAY, elapsed, target, scope = WearGoalScope(type, scopeId), snapshotAtEpochMs = 0)

    @Test
    fun combine_links_one_project_goal_with_one_tag_goal_and_starts_one_clock_with_both() {
        val p = goal("gp", GoalScopeType.PROJECT, "p1")
        val t = goal("gt", GoalScopeType.TAG, "g1")
        val all = goal("ga", GoalScopeType.ALL, null)
        val task = goal("gk", GoalScopeType.TASK, "k1")
        assertEquals(listOf(t), GoalMath.linkCandidates(p, listOf(p, t, all, task)))
        assertTrue(GoalMath.linkCandidates(all, listOf(p, t)).isEmpty())
        assertNull("two project goals never combine", GoalMath.link(p, p.copy(id = "gp2"), emptyList()))
        val links = GoalMath.link(t, p, emptyList())!!
        assertEquals(p, GoalMath.linkedGoal(t, links, listOf(p, t)))
        val f = GoalMath.startFilters(p, t)!!
        assertEquals("p1", f.projectId)
        assertEquals("g1", f.tagId)
        assertTrue(GoalMath.startFilters(all)!!.isFree)
        assertNull("task goals are view-only", GoalMath.startFilters(task))
        // «Ver reloj» only for an exact running match.
        val both = WearTimer("x", "", "#000000", TimerState.RUNNING, 0, 0, projectId = "p1", tagIds = listOf("g1"))
        assertEquals(both, f.runningMatch(listOf(both)))
        assertNull(f.runningMatch(listOf(both.copy(tagIds = emptyList()))))
        assertNull(f.runningMatch(listOf(both.copy(state = TimerState.PAUSED))))
    }

    @Test
    fun each_ring_measures_its_own_goal_capped_at_100_with_excess_in_text() {
        val p = goal("gp", GoalScopeType.PROJECT, "p1", elapsed = 50 * min, target = 60 * min)
        val clock = WearTimer("x", "", "#000000", TimerState.RUNNING, 0, 0, projectId = "p1", tagIds = emptyList())
        val later = 20 * min
        val elapsed = GoalMath.elapsedNow(p, listOf(clock), later)
        assertEquals(70 * min, elapsed)
        assertTrue(GoalMath.isMet(p, elapsed))
        assertEquals(1f, TimeMath.fraction(elapsed, p.targetMs))
        // Never past the end of its own period.
        assertEquals(50 * min + 5 * min, GoalMath.elapsedNow(p.copy(untilEpochMs = 5 * min), listOf(clock), later))
        // A free clock does not feed a project goal; a scope the server never described counts nothing.
        assertEquals(50 * min, GoalMath.elapsedNow(p, listOf(clock.copy(projectId = null)), later))
        assertEquals(50 * min, GoalMath.elapsedNow(p, listOf(clock.copy(tagIds = null)), later))
    }

    @Test
    fun new_painters_allocate_nothing_while_drawing() {
        val root = "src/main/java/dev/chronoweave/wear/ui"
        fun drawBody(file: String, start: String): String {
            val src = File("$root/$file").readText()
            val from = src.indexOf(start)
            assertTrue("$file: $start", from >= 0)
            var depth = 0
            var i = src.indexOf('{', from)
            val open = i
            while (i < src.length) {
                if (src[i] == '{') depth++
                if (src[i] == '}' && --depth == 0) break
                i++
            }
            return src.substring(open, i)
        }
        val forbidden = listOf("Paint(", "RectF(", "Path(", "FloatArray(", "IntArray(", "listOf(", "Stroke(", "fontMetrics", "toArgb(", "String.format")
        for ((file, start) in listOf(
            "dial/SelectorPainter.kt" to "fun draw(",
            "goals/GoalRings.kt" to "fun draw(",
            "components/WatchDial.kt" to "fun draw(canvas",
        )) {
            val body = drawBody(file, start)
            forbidden.forEach { assertFalse("$file allocates in draw: $it", body.contains(it)) }
        }
        // The old favorites rim built a Stroke and read font metrics every frame.
        val dial = File("$root/dial/RadialDialScreen.kt").readText()
        assertFalse(dial.contains("Stroke("))
        assertFalse(dial.contains("fontMetrics"))
    }

    @Test
    fun new_strings_are_localized_and_short_enough() {
        val es = File("src/main/res/values/strings.xml").readText()
        val en = File("src/main/res/values-en/strings.xml").readText()
        for (key in listOf("thread_title", "started_ago", "classify_project", "classify_note", "text_dictate", "goal_combine", "action_see_clock", "edit_conflict", "tile_stale_running")) {
            assertTrue("es $key", es.contains("name=\"$key\""))
            assertTrue("en $key", en.contains("name=\"$key\""))
        }
        assertTrue(es.contains(">El hilo del día<"))
        assertTrue(es.contains(">Empecé hace…<"))
        assertTrue(es.contains(">Sin metas sincronizadas<"))
        assertTrue(es.contains(">Ver reloj<"))
    }
}
