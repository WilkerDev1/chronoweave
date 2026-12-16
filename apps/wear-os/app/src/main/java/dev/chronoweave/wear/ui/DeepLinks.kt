package dev.chronoweave.wear.ui

import android.content.Intent

/**
 * Intent contract used by the Tile, complications and the Ongoing Activity to open the app.
 * Tile actions are executed by the app (never blindly from the Tile) after revalidating stale state.
 */
object DeepLinks {
    const val EXTRA_ACTION = "cw_action"
    const val EXTRA_TIMER_ID = "cw_timer_id"
    const val EXTRA_ACTIVITY_ID = "cw_activity_id"
    const val EXTRA_EXPECTED_STATE = "cw_expected_state"

    const val ACTION_PAUSE = "pause"
    const val ACTION_RESUME = "resume"
    const val ACTION_START = "start"
    /** One free clock without filters, from a Tile with nothing running. */
    const val ACTION_START_FREE = "start_free"
    const val ACTION_OPEN_DETAIL = "open_detail"
    const val ACTION_OPEN_DECK = "open_deck"
    const val ACTION_OPEN_GOALS = "open_goals"

    data class Request(val action: String, val timerId: String?, val activityId: String?, val expectedState: String?)

    fun parse(intent: Intent?): Request? {
        val action = intent?.getStringExtra(EXTRA_ACTION) ?: return null
        return Request(
            action = action,
            timerId = intent.getStringExtra(EXTRA_TIMER_ID),
            activityId = intent.getStringExtra(EXTRA_ACTIVITY_ID),
            expectedState = intent.getStringExtra(EXTRA_EXPECTED_STATE),
        )
    }
}
