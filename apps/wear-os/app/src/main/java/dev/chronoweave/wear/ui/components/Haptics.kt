package dev.chronoweave.wear.ui.components

import android.os.Build
import android.view.HapticFeedbackConstants
import android.view.View
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.platform.LocalView

/**
 * Crisp platform haptics (respect the system "touch vibration" setting because they go through
 * [View.performHapticFeedback]). Bezel detents tick, larger steps / preset changes segment-tick, commits confirm,
 * failed input rejects. Never fired on clock ticks, remote changes or retries.
 */
class ChronoHaptics(private val view: View) {
    /** One bezel detent / one-minute step. */
    fun tick() = perform(HapticFeedbackConstants.CLOCK_TICK)

    /** A coarser step (±5 min, preset or dial node change). */
    fun segment() = perform(if (Build.VERSION.SDK_INT >= 34) HapticFeedbackConstants.SEGMENT_TICK else HapticFeedbackConstants.CLOCK_TICK)

    /** Start / resume / pause committed. */
    fun confirm() = perform(HapticFeedbackConstants.CONFIRM)

    /** Stop: heavier than confirm so the two never feel alike (DESIGN_WEAR "distinct confirmation on stop"). */
    fun stop() = perform(HapticFeedbackConstants.LONG_PRESS)

    /** Bound reached / invalid input. */
    fun reject() = perform(HapticFeedbackConstants.REJECT)

    private fun perform(constant: Int) {
        view.performHapticFeedback(constant)
    }
}

@Composable
fun rememberChronoHaptics(): ChronoHaptics {
    val view = LocalView.current
    return remember(view) { ChronoHaptics(view) }
}
