package dev.chronoweave.wear.ui.pomodoro

/**
 * Accessibility + motion decisions of [PomodoroScreen], kept pure so they are unit-tested.
 *
 * H2: TalkBack's live region carries only [status], which is built from discrete inputs (phase label with block
 * n/N, paused, block done) — never from the countdown — so it changes on transitions and is silent per tick.
 */
internal object PomodoroA11y {
    /** Copper Ember → Mineral Sage when a focus block completes: a short change of ink, not a show. */
    const val SAGE_TRANSITION_MS = 200

    /** One breath of the tip on entering a phase: radius 4 → 5 → 4 px, drawn only, never repeated. */
    const val TIP_BREATH_MS = 1_600
    const val TIP_BREATH_SCALE = 1.25f

    /** Position of the tip on the 60-step crown for a fraction of time left (1 = whole crown, tip back at 12). */
    fun crownPosition(fractionLeft: Float): Float = fractionLeft.coerceIn(0f, 1f) * 60f

    /** «Reiniciar» makes sense once there is a cycle to go back from: a running phase or a set already started. */
    fun canReset(active: Boolean, cycleIndex: Int): Boolean = active || cycleIndex > 1

    fun status(
        cycleLabel: String,
        paused: Boolean,
        pausedLabel: String,
        breakReady: Boolean,
        breakActionLabel: String,
    ): String = buildString {
        append(cycleLabel)
        if (paused) append(", ").append(pausedLabel)
        if (breakReady) append(", ").append(breakActionLabel)
    }
}
