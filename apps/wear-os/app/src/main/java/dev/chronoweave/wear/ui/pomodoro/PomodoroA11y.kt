package dev.chronoweave.wear.ui.pomodoro

/**
 * Accessibility + motion decisions of [PomodoroScreen], kept pure so they are unit-tested.
 *
 * H2: TalkBack's live region carries only [status], which is built from discrete inputs (phase label with block
 * n/N, paused, block done) — never from the countdown — so it changes on transitions and is silent per tick.
 */
internal object PomodoroA11y {
    /** Copper Ember → Mineral Sage glide when a focus block completes (played on the completion transition). */
    const val SAGE_TRANSITION_MS = 1_200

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
