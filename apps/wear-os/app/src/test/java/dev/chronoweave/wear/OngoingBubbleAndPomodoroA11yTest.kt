package dev.chronoweave.wear

import dev.chronoweave.wear.data.PomodoroEngine
import dev.chronoweave.wear.data.PomodoroPhase
import dev.chronoweave.wear.data.PomodoroPreset
import dev.chronoweave.wear.data.TimerState
import dev.chronoweave.wear.data.WearPomodoro
import dev.chronoweave.wear.data.WearState
import dev.chronoweave.wear.data.WearTimer
import dev.chronoweave.wear.services.OngoingPolicy
import dev.chronoweave.wear.ui.pomodoro.PomodoroA11y
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * Watch-face Ongoing Activity bubble (channel / visibility / run policy) and Astra audit H2 / H4 / polish ③.
 */
class OngoingBubbleAndPomodoroA11yTest {

    private val min = 60_000L
    private val now = 1_800_000_000_000L

    private fun timer(id: String, elapsedMs: Long, running: Boolean) = WearTimer(
        id = id, title = "Lectura", colorHex = "#165879",
        state = if (running) TimerState.RUNNING else TimerState.PAUSED,
        accumulatedMs = if (running) 0L else elapsedMs,
        runningSinceEpochMs = if (running) now - elapsedMs else now,
    )

    private fun focus(entryId: String?, cycle: Int = 1, dueAt: Long? = null, paused: Boolean = false) = WearPomodoro(
        phase = PomodoroPhase.FOCUS, cycleIndex = cycle, focusMs = 25 * min, shortMs = 5 * min, longMs = 20 * min,
        entryId = entryId, dueAtEpochMs = dueAt, paused = paused,
    )

    private fun state(timers: List<WearTimer> = emptyList(), pomo: WearPomodoro? = null) =
        WearState(serverUrl = "http://x", activeTimers = timers, pomodoro = pomo)

    // ------------------------------------------------------------------ Ongoing Activity channel / bubble ----

    @Test
    fun ongoing_channel_is_v2_default_importance_public() {
        assertEquals("chronoweave_ongoing_v2", OngoingPolicy.CHANNEL_ID)
        assertNotEquals("importance is cached per id: the DEFAULT channel needs a new id", OngoingPolicy.LEGACY_CHANNEL_ID, OngoingPolicy.CHANNEL_ID)
        assertEquals(3, OngoingPolicy.CHANNEL_IMPORTANCE) // NotificationManager.IMPORTANCE_DEFAULT
        assertEquals(1, OngoingPolicy.VISIBILITY) // NotificationCompat.VISIBILITY_PUBLIC
        assertEquals(0, OngoingPolicy.PRIORITY) // NotificationCompat.PRIORITY_DEFAULT
    }

    @Test
    fun ongoing_service_source_is_silent_public_and_has_animated_icon() {
        val src = File("src/main/java/dev/chronoweave/wear/services/OngoingTimerService.kt").readText()
        for (needle in listOf(
            ".setStaticIcon(R.drawable.ic_stat_timer)",
            ".setAnimatedIcon(R.drawable.ic_stat_timer)",
            ".setVisibility(OngoingPolicy.VISIBILITY)",
            ".setPriority(OngoingPolicy.PRIORITY)",
            ".setOngoing(true)",
            ".setSilent(true)",
            "setSound(null, null)",
            "enableVibration(false)",
            "deleteNotificationChannel(OngoingPolicy.LEGACY_CHANNEL_ID)",
        )) assertTrue("missing $needle", src.contains(needle))
    }

    @Test
    fun service_runs_only_while_something_counts() {
        assertFalse("idle: zero foreground work", OngoingPolicy.shouldRun(state(), now))
        assertFalse(OngoingPolicy.shouldRun(state(listOf(timer("a", 5 * min, running = false))), now))
        assertEquals(OngoingPolicy.Mode.STOPWATCH, OngoingPolicy.mode(state(listOf(timer("a", 5 * min, running = true))), now))
    }

    @Test
    fun pomodoro_focus_runs_the_service_with_a_countdown() {
        val linked = timer("t1", 3 * min, running = true)
        val s = state(listOf(linked), focus("t1"))
        assertTrue(OngoingPolicy.shouldRun(s, now))
        assertEquals(OngoingPolicy.Mode.POMODORO_FOCUS, OngoingPolicy.mode(s, now))
        assertEquals(22 * min, PomodoroEngine.remainingMs(s.pomodoro!!, s.activeTimers, now))

        // Server-only focus (linked entry not mirrored yet) still keeps the bubble alive.
        val serverOnly = state(pomo = focus("missing", dueAt = now + 10 * min))
        assertEquals(OngoingPolicy.Mode.POMODORO_FOCUS, OngoingPolicy.mode(serverOnly, now))
    }

    @Test
    fun paused_or_finished_focus_and_breaks_stop_the_service() {
        val paused = state(listOf(timer("t1", 3 * min, running = false)), focus("t1"))
        assertFalse(OngoingPolicy.shouldRun(paused, now))
        val finished = state(pomo = focus("missing", dueAt = now - 1))
        assertFalse(OngoingPolicy.shouldRun(finished, now))
        val onBreak = state(pomo = focus(null).copy(phase = PomodoroPhase.SHORT_BREAK, dueAtEpochMs = now + 5 * min))
        assertFalse("a break has no running clock", OngoingPolicy.shouldRun(onBreak, now))
    }

    @Test
    fun ongoing_signature_ignores_ticks_but_tracks_pomodoro_transitions() {
        val s = state(listOf(timer("t1", 3 * min, running = true)), focus("t1", dueAt = now + 22 * min))
        assertEquals(OngoingPolicy.signature(s), OngoingPolicy.signature(s))
        val paused = s.copy(pomodoro = s.pomodoro!!.copy(paused = true))
        assertNotEquals(OngoingPolicy.signature(s), OngoingPolicy.signature(paused))
        val stopped = s.copy(pomodoro = null)
        assertNotEquals(OngoingPolicy.signature(s), OngoingPolicy.signature(stopped))
    }

    // ------------------------------------------------------------------------------- H2: no tick spam ----

    @Test
    fun h2_live_status_does_not_depend_on_the_countdown() {
        val a = PomodoroA11y.status("Enfoque · 1/4", paused = false, pausedLabel = "En pausa", breakReady = false, breakActionLabel = "Descansar 5 min")
        assertEquals("Enfoque · 1/4", a)
        assertEquals("Enfoque · 1/4, En pausa", PomodoroA11y.status("Enfoque · 1/4", true, "En pausa", false, "x"))
        assertEquals("¡Bloque hecho! · 1/4, Descansar 5 min", PomodoroA11y.status("¡Bloque hecho! · 1/4", false, "En pausa", true, "Descansar 5 min"))
    }

    @Test
    fun h2_h4_pomodoro_screen_has_no_ticking_live_region_and_no_raw_tap_gestures() {
        val src = File("src/main/java/dev/chronoweave/wear/ui/pomodoro/PomodoroScreen.kt").readText()
        assertEquals("exactly one live region (discrete status)", 1, Regex("liveRegion\\s*=").findAll(src).count())
        val live = src.indexOf("liveRegion = LiveRegionMode.Polite")
        val liveBlock = src.substring(live, src.indexOf('}', live))
        assertTrue("live region must announce the discrete status", liveBlock.contains("statusAnnouncement"))
        assertFalse("countdown must never be in the live region", liveBlock.contains("countdown"))
        assertFalse("H4: no raw detectTapGestures", src.contains("detectTapGestures"))
        assertTrue(src.contains("onClickLabel = changePresetLabel"))
        assertTrue(src.contains("onClickLabel = changeActivityLabel"))
        assertTrue("bezel input preserved", src.contains(".bezelSteps(enabled = ready"))
    }

    @Test
    fun h4_a11y_strings_are_localized() {
        val es = File("src/main/res/values/strings.xml").readText()
        val en = File("src/main/res/values-en/strings.xml").readText()
        for (key in listOf("pomo_a11y_preset", "pomo_a11y_change_preset", "pomo_a11y_activity", "pomo_a11y_change_activity")) {
            assertTrue("es $key", es.contains("name=\"$key\""))
            assertTrue("en $key", en.contains("name=\"$key\""))
        }
        assertTrue(es.contains("<string name=\"pomo_take_break\">Descansar %1\$d min</string>"))
    }

    // ------------------------------------------------------------- Polish ③: sage break action ----

    @Test
    fun break_action_offers_5_min_then_20_after_block_4() {
        val preset = PomodoroPreset(25, 5)
        val afterBlock1 = focus(null, cycle = 2).copy(phase = PomodoroPhase.IDLE, remainingMs = 0L)
        assertTrue(afterBlock1.isBreakReady)
        assertEquals(5, PomodoroEngine.nextBreakMinutes(afterBlock1, preset))
        val afterBlock4 = focus(null, cycle = 1).copy(phase = PomodoroPhase.IDLE, remainingMs = 0L) // wrapped to 1
        assertEquals(20, PomodoroEngine.nextBreakMinutes(afterBlock4, preset))
        assertEquals(5, PomodoroEngine.nextBreakMinutes(null, preset))
        assertEquals("copper → sage in 200 ms (spec §2.1)", 200, PomodoroA11y.SAGE_TRANSITION_MS)
    }

    @Test
    fun home_pager_exposes_swipeable_pomodoro_page_with_bezel_guard() {
        val mainSrc = File("src/main/java/dev/chronoweave/wear/ui/MainActivity.kt").readText()
        assertTrue("uses HorizontalPagerScaffold", mainSrc.contains("HorizontalPagerScaffold("))
        assertTrue("uses Wear HorizontalPager", mainSrc.contains("HorizontalPager("))
        assertTrue("3-page home pager (Deck + Pomodoro + Hilo)", mainSrc.contains("rememberPagerState(initialPage = 0) { 3 }"))
        assertTrue("passes active-page guard to Pomodoro", mainSrc.contains("isActivePage = pagerState.currentPage == 1"))
        assertTrue("the day's thread only takes the bezel once settled", mainSrc.contains("isActivePage = pagerState.settledPage == 2 && pagerState.currentPage == 2"))
        for (page in listOf("0 -> {", "1 -> PomodoroScreen(", "else -> DayThreadScreen(")) assertTrue("explicit page $page", mainSrc.contains(page))
        val pomoSrc = File("src/main/java/dev/chronoweave/wear/ui/pomodoro/PomodoroScreen.kt").readText()
        assertTrue("Pomodoro bezel gated on active page", pomoSrc.contains(".bezelSteps(enabled = ready && isActivePage"))
    }
}
