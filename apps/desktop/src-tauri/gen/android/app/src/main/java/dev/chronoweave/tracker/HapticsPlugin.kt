// Tauri 2 Android plugin: native haptic feedback for the ChronoWeave web UI.
//
// The Rust side (src-tauri/src/haptics.rs) registers it with
//   api.register_android_plugin("dev.chronoweave.tracker", "HapticsPlugin")
// and fires `trigger` off the async runtime, so a haptic never stalls the UI.
//
// Styles map to the system haptic vocabulary (HapticFeedbackConstants), which
// Android 14+ renders with tuned primitives on linear-resonant actuators such
// as the Galaxy S24 Ultra's X-axis motor and which honours the user's
// "touch feedback" setting. Only `pomodoro` drives the vibrator directly: a
// phase change is an alarm-like event, not a touch response.
package dev.chronoweave.tracker

import android.app.Activity
import android.content.Context
import android.os.Build
import android.os.VibrationAttributes
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.util.Log
import android.view.HapticFeedbackConstants
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@InvokeArg
class HapticArgs {
    var style: String = "light"
}

@TauriPlugin
class HapticsPlugin(private val activity: Activity) : Plugin(activity) {

    /** `{ style }` → `{ style }`. Resolves as soon as the haptic is queued. */
    @Command
    fun trigger(invoke: Invoke) {
        val style = try {
            invoke.parseArgs(HapticArgs::class.java).style
        } catch (e: Exception) {
            invoke.reject("invalid haptic args: ${e.message}")
            return
        }
        if (style !in STYLES) {
            invoke.reject("unknown haptic style: $style")
            return
        }
        try {
            activity.runOnUiThread {
                try {
                    if (style == "pomodoro") playPomodoro() else performViewHaptic(style)
                } catch (e: Exception) {
                    // Emulators, devices without a motor, OEM quirks: never crash.
                    Log.d(TAG, "haptic '$style' skipped: ${e.message}")
                }
            }
        } catch (e: Exception) {
            Log.d(TAG, "haptic '$style' not posted: ${e.message}")
        }
        invoke.resolve(JSObject().put("style", style))
    }

    private fun performViewHaptic(style: String) {
        val view = activity.window?.decorView ?: return
        view.performHapticFeedback(feedbackConstant(style), HapticFeedbackConstants.FLAG_IGNORE_VIEW_SETTING)
    }

    private fun feedbackConstant(style: String): Int {
        val sdk = Build.VERSION.SDK_INT
        return when (style) {
            // Ultra-crisp detent for dial snapping (5m/15m) and scrubbers.
            "tick" -> if (sdk >= 34) HapticFeedbackConstants.SEGMENT_FREQUENT_TICK else HapticFeedbackConstants.CLOCK_TICK
            // Tab switch, chip toggle, segmented control.
            "light" -> if (sdk >= 34) HapticFeedbackConstants.SEGMENT_TICK else HapticFeedbackConstants.KEYBOARD_TAP
            // Drag start: lifting a timeline block / reorder handle (ASTRA M6).
            "drag" -> if (sdk >= 30) HapticFeedbackConstants.GESTURE_START else HapticFeedbackConstants.CLOCK_TICK
            // Express Play, Pause/Resume, @project / #tag pick, button tap.
            "medium" -> HapticFeedbackConstants.CONTEXT_CLICK
            // Timer stopped & saved, entry created, goal completed.
            "confirm" -> if (sdk >= 30) HapticFeedbackConstants.CONFIRM else HapticFeedbackConstants.CONTEXT_CLICK
            // Discard prompt, destructive confirmation.
            "warning" -> HapticFeedbackConstants.LONG_PRESS
            // Validation error, failed action.
            "error" -> if (sdk >= 30) HapticFeedbackConstants.REJECT else HapticFeedbackConstants.LONG_PRESS
            else -> HapticFeedbackConstants.CONTEXT_CLICK
        }
    }

    /** Pomodoro phase end: three rising pulses, unmistakable yet refined. */
    private fun playPomodoro() {
        val vibrator = vibrator() ?: return
        if (!vibrator.hasVibrator()) return
        if (Build.VERSION.SDK_INT < 26) {
            @Suppress("DEPRECATION")
            vibrator.vibrate(POMODORO_TIMINGS, -1)
            return
        }
        val effect = if (vibrator.hasAmplitudeControl()) {
            VibrationEffect.createWaveform(POMODORO_TIMINGS, POMODORO_AMPLITUDES, -1)
        } else {
            VibrationEffect.createWaveform(POMODORO_TIMINGS, -1)
        }
        if (Build.VERSION.SDK_INT >= 33) {
            vibrator.vibrate(effect, VibrationAttributes.createForUsage(VibrationAttributes.USAGE_ALARM))
        } else {
            vibrator.vibrate(effect)
        }
    }

    private fun vibrator(): Vibrator? = try {
        if (Build.VERSION.SDK_INT >= 31) {
            (activity.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager)?.defaultVibrator
        } else {
            @Suppress("DEPRECATION")
            activity.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
        }
    } catch (e: Exception) {
        null
    }

    private companion object {
        const val TAG = "ChronoWeaveHaptics"
        val STYLES = setOf("tick", "light", "medium", "confirm", "warning", "error", "pomodoro", "drag")
        val POMODORO_TIMINGS = longArrayOf(0, 45, 80, 45, 80, 95)
        val POMODORO_AMPLITUDES = intArrayOf(0, 150, 0, 190, 0, 240)
    }
}
