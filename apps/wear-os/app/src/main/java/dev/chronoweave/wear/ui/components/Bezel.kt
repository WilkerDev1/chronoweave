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
import androidx.compose.ui.input.rotary.onRotaryScrollEvent
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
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
 * ambient mode; each committed detent fires one crisp CLOCK_TICK (or SEGMENT_TICK) haptic — never on clock ticks or
 * remote changes.
 */
/** Which tactile tick a committed bezel detent produces. */
enum class BezelTick { CLOCK, SEGMENT, NONE }

@Composable
fun Modifier.bezelSteps(
    enabled: Boolean = true,
    haptics: Boolean = true,
    tick: BezelTick = BezelTick.CLOCK,
    onStep: (Int) -> Unit,
): Modifier {
    val focusRequester = remember { FocusRequester() }
    val stepper = remember { BezelStepper() }
    val haptic = rememberChronoHaptics()
    val ambient = LocalAmbient.current.isAmbient
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val latestOnStep by rememberUpdatedState(onStep)
    val latestEnabled by rememberUpdatedState(enabled)
    val latestAmbient by rememberUpdatedState(ambient)
    val latestHaptics by rememberUpdatedState(haptics)
    val latestTick by rememberUpdatedState(tick)

    LaunchedEffect(enabled, ambient, lifecycle) {
        stepper.reset()
        if (!enabled || ambient) return@LaunchedEffect
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            stepper.reset()
            runCatching { focusRequester.requestFocus() }
        }
    }
    return this
        .onRotaryScrollEvent { event ->
            if (!latestEnabled || latestAmbient || !lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
                return@onRotaryScrollEvent false
            }
            val steps = stepper.feed(event.verticalScrollPixels)
            if (steps != 0) {
                if (latestHaptics) when (latestTick) {
                    BezelTick.CLOCK -> haptic.tick()
                    BezelTick.SEGMENT -> haptic.segment()
                    BezelTick.NONE -> Unit
                }
                latestOnStep(steps)
            }
            true
        }
        .focusRequester(focusRequester)
        .focusable()
}
