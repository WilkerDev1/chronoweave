package dev.chronoweave.wear.ui.components

import androidx.compose.foundation.focusable
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.rotary.onRotaryScrollEvent
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlin.math.abs
import kotlin.math.sign

/**
 * Converts rotary scroll pixels into discrete steps.
 *
 * The Galaxy Watch 6 Classic bezel is a low-resolution detent device: every click arrives as one event with a
 * large delta, which we map to exactly one step. High-resolution crowns send many small deltas, which we
 * accumulate until [thresholdPx]. Direction changes drop the remainder so reversing feels immediate.
 */
class BezelStepper(
    private val thresholdPx: Float = 48f,
    private val detentMinPx: Float = 20f,
) {
    private var accumulated = 0f

    fun feed(deltaPx: Float): Int {
        if (deltaPx == 0f) return 0
        if (abs(deltaPx) >= detentMinPx) {
            accumulated = 0f
            return deltaPx.sign.toInt()
        }
        if (accumulated != 0f && accumulated.sign != deltaPx.sign) accumulated = 0f
        accumulated += deltaPx
        val steps = (accumulated / thresholdPx).toInt()
        accumulated -= steps * thresholdPx
        return steps
    }

    fun reset() {
        accumulated = 0f
    }
}

/**
 * Bezel input for custom (non-list) screens. Listens ONLY while [enabled], the screen is RESUMED and not in
 * ambient mode; each committed detent fires one subtle TextHandleMove haptic (never on ticks or remote changes).
 */
@Composable
fun Modifier.bezelSteps(
    enabled: Boolean = true,
    haptics: Boolean = true,
    onStep: (Int) -> Unit,
): Modifier {
    val focusRequester = remember { FocusRequester() }
    val stepper = remember { BezelStepper() }
    val haptic = LocalHapticFeedback.current
    val ambient = LocalAmbient.current.isAmbient
    val lifecycleState by LocalLifecycleOwner.current.lifecycle.currentStateFlow.collectAsStateWithLifecycle()
    val active = enabled && !ambient && lifecycleState.isAtLeast(Lifecycle.State.RESUMED)
    val latestOnStep by rememberUpdatedState(onStep)

    LaunchedEffect(active) {
        stepper.reset()
        if (active) runCatching { focusRequester.requestFocus() }
    }
    return this
        .onRotaryScrollEvent { event ->
            if (!active) return@onRotaryScrollEvent false
            val steps = stepper.feed(event.verticalScrollPixels)
            if (steps != 0) {
                if (haptics) haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                latestOnStep(steps)
            }
            true
        }
        .focusRequester(focusRequester)
        .focusable()
}
